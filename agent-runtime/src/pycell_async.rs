// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
//! Cooperative execution on a host-provided Rust executor.
use super::{Error, Op, Progress, Request, Result, Run, Session, Step, Value, BUILTINS};
use std::future::poll_fn;
use std::task::Poll;

const SLICE: usize = 256;

/// Returned only after committing all cell bindings.
#[derive(Debug, PartialEq, Eq)]
pub struct Completion {
    pub value: Value,
    pub output: String,
}

async fn yield_once() {
    let mut first = true;
    poll_fn(|cx| {
        if std::mem::take(&mut first) {
            cx.waker().wake_by_ref();
            Poll::Pending
        } else {
            Poll::Ready(())
        }
    })
    .await
}

fn validate_calls(ops: &[Op]) -> Result<()> {
    if ops
        .iter()
        .any(|op| matches!(op, Op::Call(name, _, false) if !BUILTINS.contains(&name.as_str())))
    {
        return Err(Error::Denied);
    }
    Ok(())
}

impl Session {
    /// Preview a typed async cell without running it or creating host futures.
    pub fn check_async(&self, source: &str) -> Result<super::Kind> {
        if self.contracts.is_none() {
            return Err(Error::Denied);
        }
        let program = super::compile(source)?;
        let result = self.analyze(&program)?;
        validate_calls(&program.ops)?;
        Ok(result)
    }

    /// Run a typed cell. Every external call must explicitly use await.
    /// The trusted handler reviews untrusted requests and decides whether to answer.
    /// Drop the future to cancel local execution. External effects require host coordination.
    pub async fn run_async(
        &mut self,
        source: &str,
        handler: impl AsyncFnMut(&Request<'_>) -> Result<Value>,
    ) -> Result<Completion> {
        if self.contracts.is_none() {
            return Err(Error::Denied);
        }
        self.prepare(source)?.drive_async(handler).await
    }
}

impl Request<'_> {
    /// One-based ordinal within this cell, stable across snapshot replay.
    pub fn ordinal(&self) -> usize {
        self.run.answers.len() + 1
    }

    /// Answer a manually reviewed or recovered request, then handle subsequent
    /// calls asynchronously. The current request is never sent to the handler.
    pub async fn resume_async(
        self,
        answer: Value,
        handler: impl AsyncFnMut(&Request<'_>) -> Result<Value>,
    ) -> Result<Completion> {
        self.answer(answer)?.drive_async(handler).await
    }
}

impl Run<'_> {
    async fn drive_async(
        mut self,
        mut handler: impl AsyncFnMut(&Request<'_>) -> Result<Value>,
    ) -> Result<Completion> {
        if self.session.contracts.is_none() {
            return Err(Error::Denied);
        }
        validate_calls(&self.ops)?;
        loop {
            self = match self.advance(SLICE)? {
                Progress::Yield(run) => run,
                Progress::Ready(Step::Complete { value, output }) => {
                    return Ok(Completion { value, output })
                }
                Progress::Ready(Step::Request(request)) => {
                    let answer = handler(&request).await?;
                    request.answer(answer)?
                }
            };
            yield_once().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Kind, Signature};
    use super::*;
    use std::future::{pending, Future};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    use std::task::{Context, Wake, Waker};

    #[derive(Default)]
    struct Counter(AtomicUsize);
    impl Wake for Counter {
        fn wake(self: Arc<Self>) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn finish<F: Future>(future: F) -> F::Output {
        let count = Arc::new(Counter::default());
        let waker = Waker::from(count.clone());
        let mut cx = Context::from_waker(&waker);
        let mut fut = std::pin::pin!(future);
        for _ in 0..5000 {
            count.0.store(0, Ordering::SeqCst);
            if let Poll::Ready(done) = fut.as_mut().poll(&mut cx) {
                return done;
            }
            assert!(count.0.load(Ordering::SeqCst) > 0);
        }
        panic!("future failed to terminate");
    }
    fn price() -> Signature<'static> {
        Signature {
            name: "price",
            args: &[Kind::Int],
            result: Kind::Int,
        }
    }
    fn typed() -> Session {
        Session::typed(100_000, &[price()]).unwrap()
    }

    #[test]
    fn ordering_and_cooperative_wait() {
        let mut s = typed();
        let code = "x = 0\nfor i in [1,2,3]:\n    x = x + await price(i)\nprint(x)\nx";
        let mut seen = Vec::new();
        assert_eq!(s.check_async(code), Ok(Kind::Int));
        let result = finish(s.run_async(code, async |req| {
            yield_once().await;
            seen.push((req.ordinal(), req.args()[0].clone()));
            Ok(Value::Int(4))
        }))
        .unwrap();
        assert_eq!(
            seen,
            [(1, Value::Int(1)), (2, Value::Int(2)), (3, Value::Int(3))]
        );
        assert_eq!(
            result,
            Completion {
                value: Value::Int(12),
                output: "12\n".into()
            }
        );
        assert_eq!(s.check("x"), Ok(Kind::Int));
    }

    #[test]
    fn preflight_precedes_dispatch() {
        let mut s = typed();
        for code in [
            "await price(1) + price(2)",
            "await price([1])",
            "await sum([1])",
            "await 7",
            "await price(1)\nif False:\n    price(2)",
            "await unknown(1)",
        ] {
            assert!(s.check_async(code).is_err(), "{code}");
            let result = finish(s.run_async(code, async |_| panic!("unexpected dispatch")));
            assert!(result.is_err());
        }
        let mut dynamic = Session::new(500, &["price"]).unwrap();
        assert_eq!(
            finish(dynamic.run_async("await price(7)", async |_| panic!())),
            Err(Error::Denied)
        );
    }

    #[test]
    fn dropping_pending_host_work_rolls_back() {
        let mut s = typed();
        s.bind("x", Value::Int(1)).unwrap();
        let mut requests = 0;
        {
            let mut fut = std::pin::pin!(s.run_async("x = 4\nawait price(x)", async |_| {
                requests += 1;
                pending().await
            }));
            let mut cx = Context::from_waker(Waker::noop());
            assert!(fut.as_mut().poll(&mut cx).is_pending());
            assert!(fut.as_mut().poll(&mut cx).is_pending());
        }
        assert_eq!(requests, 1);
        assert!(s.remaining() < 100_000);
        assert_eq!(s.vars["x"], Value::Int(1));
    }

    #[test]
    fn compute_yields_and_preserves_fuel() {
        let mut s = typed();
        let mut other = typed();
        let code = "x = 0\nfor i in range(500):\n    x = x+i\nx";
        let mut f = Box::pin(s.run_async(code, async |_| panic!()));
        let wake = Arc::new(Counter::default());
        let waker = Waker::from(wake.clone());
        assert!(f
            .as_mut()
            .poll(&mut Context::from_waker(&waker))
            .is_pending());
        assert_eq!(wake.0.load(Ordering::SeqCst), 1);
        assert_eq!(finish(f).unwrap().value, Value::Int(124750));
        assert!(matches!(other.start(code), Ok(Step::Complete { .. })));
        assert_eq!(other.remaining(), s.remaining());
    }

    #[test]
    fn denial_and_invalid_result_abort() {
        let mut s = typed();
        let code = "x=4\nawait price(x)";
        assert_eq!(
            finish(s.run_async(code, async |_| Err(Error::Denied))),
            Err(Error::Denied)
        );
        assert_eq!(
            finish(s.run_async(code, async |_| Ok(Value::Bool(false)))),
            Err(Error::Type)
        );
        assert!(!s.vars.contains_key("x"));
        let code = "for i in range(17):\n    await price(i)";
        let mut n = 0;
        assert_eq!(
            finish(s.run_async(code, async |_| {
                n += 1;
                Ok(Value::Int(1))
            })),
            Err(Error::Limit)
        );
        assert_eq!(n, 16);
    }

    #[test]
    fn resume_without_redispatch() {
        let mut s = typed();
        let mut saved = Vec::new();
        let code = "await price(1) + await price(2) + await price(3)";
        assert_eq!(
            finish(s.run_async(code, async |req| {
                if req.ordinal() == 1 {
                    return Ok(Value::Int(10));
                }
                saved = req.snapshot()?;
                Err(Error::Denied)
            })),
            Err(Error::Denied)
        );
        let mut recovery = super::super::Recovery::open_typed(&saved, 100_000, &[price()]).unwrap();
        let req = recovery.recover_request().unwrap();
        assert_eq!(req.ordinal(), 2);
        let result = finish(req.resume_async(Value::Int(20), async |last| {
            assert_eq!(last.ordinal(), 3);
            Ok(Value::Int(30))
        }))
        .unwrap();
        assert_eq!(result.value, Value::Int(60));
    }
}
