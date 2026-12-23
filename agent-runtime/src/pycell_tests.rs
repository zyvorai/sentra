// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
use super::*;
use Value::{Bool, Int, List};

fn run(session: &mut Session, code: &str) -> Result<Value> {
    match session.start(code)? {
        Step::Complete { value, .. } => Ok(value),
        Step::Request(_) => Err(Error::Denied),
    }
}
fn fresh() -> Session {
    Session::new(100_000, &[]).unwrap()
}

#[test]
fn agent_calculation() {
    let mut session = fresh();
    session.bind("latencies", List(vec![2, 4, 9, 11])).unwrap();
    let code="total = 0\nfor x in latencies:\n    if x > 3:\n        total = total + x\nprint(total)\ntotal // len(latencies)";
    match session.start(code).unwrap() {
        Step::Complete { value, output } => {
            assert_eq!(value, Int(6));
            assert_eq!(output, "24\n");
        }
        _ => panic!(),
    }
    assert_eq!(run(&mut session, "total + latencies[-1]"), Ok(Int(35)));
    assert_eq!(run(&mut fresh(), "total"), Err(Error::UnknownName));
}

#[test]
fn integer_semantics() {
    let mut s = fresh();
    for (expr, n) in [
        ("-7 // 3", -3),
        ("7 // -3", -3),
        ("-7 % 3", 2),
        ("7 % -3", -2),
        ("2 + 3 * 4", 14),
        ("abs(-4) * (1 + 2)", 12),
        ("sum(range(10))", 45),
        ("min([2,3]) + max([4,6])", 8),
        ("[5,6][-2]", 5),
    ] {
        assert_eq!(run(&mut s, expr), Ok(Int(n)));
    }
    assert_eq!(run(&mut s, "3 * 2 == 6"), Ok(Bool(true)));
    for expr in [
        "1 // 0",
        "2 % 0",
        "9223372036854775807+1",
        "(-9223372036854775807-1)//-1",
        "sum([9223372036854775807,1])",
    ] {
        assert_eq!(run(&mut s, expr), Err(Error::Arithmetic));
    }
    assert_eq!(run(&mut s, "[3][-2]"), Err(Error::Index));
    assert_eq!(run(&mut s, "[1]+2"), Err(Error::Type));
}

#[test]
fn nested_iteration() {
    let src = "v = 0\nfor a in range(4):\n    for b in [1, 2]:\n        v = v + a*b\nv";
    assert_eq!(run(&mut fresh(), src), Ok(Int(18)));
    assert_eq!(
        run(&mut fresh(), "for i in []:\n    x = 1\nx"),
        Err(Error::UnknownName)
    );
}

#[test]
fn tool_continuation() {
    let mut s = Session::new(1000, &["lookup"]).unwrap();
    let Step::Request(first) = s.start("base = 8\nlookup(base) + lookup([1,2])").unwrap() else {
        panic!()
    };
    assert_eq!(first.name(), "lookup");
    assert_eq!(first.args(), &[Int(8)]);
    let Step::Request(second) = first.resume(Int(10)).unwrap() else {
        panic!()
    };
    assert_eq!(second.args(), &[List(vec![1, 2])]);
    let Step::Complete { value, .. } = second.resume(Int(5)).unwrap() else {
        panic!()
    };
    assert_eq!(value, Int(15));
    assert_eq!(run(&mut s, "base"), Ok(Int(8)));
    assert!(s.remaining() < 950);
}

#[test]
fn rollback_on_denial_or_error() {
    let mut s = Session::new(1000, &["lookup"]).unwrap();
    s.bind("x", Int(1)).unwrap();
    assert_eq!(run(&mut s, "x = 2\nlookup(7)"), Err(Error::Denied));
    assert_eq!(run(&mut s, "x = 3\n1//0"), Err(Error::Arithmetic));
    assert_eq!(run(&mut s, "x"), Ok(Int(1)));
    let Step::Request(req) = s.start("x = 4\nlookup(0)").unwrap() else {
        panic!()
    };
    assert!(matches!(req.resume(List(vec![0; 1025])), Err(Error::Limit)));
    assert_eq!(run(&mut s, "x"), Ok(Int(1)));
}

#[test]
fn preflight_denies_invalid_source() {
    let mut s = Session::new(100_000, &["lookup"]).unwrap();
    assert!(matches!(s.start("lookup(2)\nopen(1)"), Err(Error::Denied)));
    for code in [
        "import os",
        "__import__(1)",
        "1.real",
        "while True:\n    pass",
        "if True:",
        "for i in range(3):\n  x = 2",
        "x = 'abc'",
        "1 < 2 < 3",
        "if False:\n    y = ",
        "1;2",
        "λ",
        "a[",
        "lookup = 2",
    ] {
        assert!(s.start(code).is_err(), "{code}");
    }
}

#[test]
fn bounded_work() {
    let mut s = Session::new(500, &[]).unwrap();
    assert_eq!(
        run(
            &mut s,
            "for i in range(100):\n    for j in range(100):\n        x = i+j"
        ),
        Err(Error::Limit)
    );
    assert_eq!(s.remaining(), 0);
    assert_eq!(run(&mut s, "1"), Err(Error::Limit));
    for code in ["range(1025)", "print(range(1024))"] {
        assert_eq!(run(&mut fresh(), code), Err(Error::Limit));
    }
    assert_eq!(run(&mut fresh(), &"(".repeat(500)), Err(Error::Limit));
    assert_eq!(run(&mut fresh(), &" ".repeat(8193)), Err(Error::Limit));
}

#[test]
fn suspension_preserves_limits() {
    let mut s = Session::new(100, &["lookup"]).unwrap();
    let Step::Request(req) = s.start("lookup(1)").unwrap() else {
        panic!()
    };
    assert!(matches!(req.resume(List(vec![1; 100])), Err(Error::Limit)));
    assert_eq!(s.remaining(), 0);
    let mut s = Session::new(10000, &["lookup"]).unwrap();
    let mut result = s.start("for i in range(17):\n    lookup(i)");
    for _ in 0..16 {
        let Ok(Step::Request(r)) = result else {
            panic!()
        };
        result = r.resume(Int(0));
    }
    assert!(matches!(result, Err(Error::Limit)));
}

#[test]
fn malformed_input_does_not_panic() {
    let alphabet = b"()=><+-*/%,:[]01_x \n#";
    let mut seed = 127u32;
    for n in 1..5000 {
        let code: String = (0..n % 80)
            .map(|_| {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                alphabet[seed as usize % alphabet.len()] as char
            })
            .collect();
        let _ = run(&mut fresh(), &code);
    }
}

#[test]
fn checkpoint_is_local_and_never_refunds_fuel() {
    let mut s = fresh();
    assert!(!s.restore());
    run(&mut s, "x = [1,2]").unwrap();
    s.checkpoint().unwrap();
    run(&mut s, "x = [9]\ny = 7").unwrap();
    let left = s.remaining();
    assert!(s.restore());
    assert_eq!(s.remaining(), left);
    assert!(!s.restore());
    assert_eq!(run(&mut s, "sum(x)"), Ok(Int(3)));
    assert_eq!(run(&mut s, "y"), Err(Error::UnknownName));
    assert!(matches!(s.start("fetch(1)"), Err(Error::Denied)));
}

#[test]
fn binding_and_name_limits() {
    let mut s = fresh();
    assert_eq!(s.bind("range", Int(1)), Err(Error::Denied));
    assert_eq!(
        s.bind("data", List(vec![0; MAX_ITEMS + 1])),
        Err(Error::Limit)
    );
    for i in 0..MAX_NAMES {
        s.bind(&format!("k{i}"), Int(0)).unwrap();
    }
    assert_eq!(run(&mut s, "extra = 1"), Err(Error::Limit));
    assert_eq!(run(&mut s, "k0 = 8\nk0"), Ok(Int(8)));
}

#[test]
fn restart_idle_checkpoint_and_fuel() {
    let mut s = Session::new(5000, &["fetch", "rate"]).unwrap();
    s.bind("numbers", List(vec![i64::MIN, i64::MAX])).unwrap();
    run(&mut s, "a = True\nb = None\nn = 9").unwrap();
    s.checkpoint().unwrap();
    run(&mut s, "a = False\nn = 11").unwrap();
    let data = s.snapshot().unwrap();
    assert_eq!(s.snapshot().unwrap(), data);
    assert!(matches!(Recovery::open(&data, 1, &[]), Err(Error::Limit)));
    assert!(matches!(
        Recovery::open(&data, 5000, &["extra"]),
        Err(Error::Denied)
    ));
    let idle = Recovery::open(&data, 5000, &["rate"]).unwrap();
    assert!(!idle.is_pending());
    let mut copy = idle.into_session().unwrap();
    assert_eq!(copy.remaining(), s.remaining());
    assert_eq!(run(&mut copy, "fetch(0)"), Err(Error::Denied));
    assert_eq!(run(&mut copy, "a"), Ok(Bool(false)));
    assert_eq!(run(&mut copy, "n"), Ok(Int(11)));
    assert!(copy.restore());
    assert_eq!(run(&mut copy, "n"), Ok(Int(9)));
    assert_eq!(run(&mut copy, "a"), Ok(Bool(true)));
    assert_eq!(run(&mut copy, "b"), Ok(Value::None));
    assert_eq!(run(&mut copy, "numbers[0]"), Ok(Int(i64::MIN)));
}

#[test]
fn suspended_loop_roundtrip() {
    let mut s = Session::new(5000, &["score"]).unwrap();
    let code = "total = 0\nfor x in [2,4]:\n    print(x)\n    total = total + score(x)\ntotal";
    let Step::Request(first) = s.start(code).unwrap() else {
        panic!()
    };
    let Step::Request(second) = first.resume(Int(7)).unwrap() else {
        panic!()
    };
    let bytes = second.snapshot().unwrap();
    let Step::Complete { value, output } = second.resume(Int(9)).unwrap() else {
        panic!()
    };
    assert_eq!(output, "2\n4\n");
    assert_eq!(value, Int(16));
    assert!(matches!(
        Recovery::open(&bytes, 5000, &[]),
        Err(Error::Denied)
    ));
    let mut recovery = Recovery::open(&bytes, 5000, &["score"]).unwrap();
    assert!(recovery.is_pending());
    let req = recovery.recover_request().unwrap();
    assert_eq!(req.name(), "score");
    assert_eq!(req.args(), &[Int(4)]);
    assert_eq!(req.snapshot().unwrap(), bytes);
    let Step::Complete {
        value: v,
        output: o,
    } = req.resume(Int(9)).unwrap()
    else {
        panic!()
    };
    assert_eq!((v, o), (value, output));
    assert!(recovery.recover_request().is_err());
    let mut copy = recovery.into_session().unwrap();
    assert_eq!(copy.remaining(), s.remaining());
    assert_eq!(run(&mut copy, "total"), Ok(Int(16)));
}

#[test]
fn dropping_recovered_request_discards_uncommitted_state() {
    let mut s = Session::new(500, &["ask"]).unwrap();
    s.bind("x", Int(1)).unwrap();
    let Step::Request(req) = s.start("x = 9\nask(x)").unwrap() else {
        panic!()
    };
    let bytes = req.snapshot().unwrap();
    drop(req);
    assert!(Recovery::open(&bytes, 500, &["ask"])
        .unwrap()
        .into_session()
        .is_err());
    let mut recovery = Recovery::open(&bytes, 500, &["ask"]).unwrap();
    drop(recovery.recover_request().unwrap());
    let mut restored = recovery.into_session().unwrap();
    assert_eq!(restored.remaining(), s.remaining());
    assert_eq!(run(&mut restored, "x"), Ok(Int(1)));
}

#[test]
fn exhausted_session_stays_exhausted() {
    let mut s = Session::new(1, &[]).unwrap();
    assert_eq!(run(&mut s, "1"), Err(Error::Limit));
    let mut copy = Recovery::open(&s.snapshot().unwrap(), 0, &[])
        .unwrap()
        .into_session()
        .unwrap();
    assert_eq!(run(&mut copy, "1"), Err(Error::Limit));
}

#[test]
fn reject_truncation_damage_and_oversize() {
    let mut s = fresh();
    run(&mut s, "x = [2,3]").unwrap();
    let bytes = s.snapshot().unwrap();
    for i in 0..bytes.len() {
        assert!(Recovery::open(&bytes[..i], 100_000, &[]).is_err());
        let mut bad = bytes.clone();
        bad[i] ^= 1;
        assert!(Recovery::open(&bad, 100_000, &[]).is_err());
    }
    assert!(Recovery::open(&vec![0; MAX_SNAPSHOT + 1], 100_000, &[]).is_err());
}

fn score_signature() -> Signature<'static> {
    Signature {
        name: "score",
        args: &[Kind::Int, Kind::List],
        result: Kind::Int,
    }
}

#[test]
fn check_is_pure_and_checks_past_requests() {
    let mut s = Session::typed(5000, &[score_signature()]).unwrap();
    s.bind("x", Int(8)).unwrap();
    let before = s.snapshot().unwrap();
    let src = "# line 1\nx = score(1, [2])\n\nif False:\n    print(sum(True))";
    let expected = Error::Check {
        line: 5,
        issue: TypeIssue::Expected {
            expected: Kind::List,
            actual: Kind::Bool,
        },
    };
    assert_eq!(s.check(src), Err(expected));
    assert_eq!(s.snapshot().unwrap(), before);
    assert!(matches!(s.start(src),Err(e) if e==expected));
    assert_eq!(run(&mut s, "x"), Ok(Int(8)));
}

#[test]
fn typed_tool_roundtrip() {
    let mut s = Session::typed(5000, &[score_signature()]).unwrap();
    let code = "n = 1\nfor i in range(2):\n    if i > 0:\n        n = score(i,[n])\nn";
    assert_eq!(s.check(code), Ok(Kind::Int));
    let Step::Request(request) = s.start(code).unwrap() else {
        panic!()
    };
    assert_eq!(request.args(), &[Int(1), List(vec![1])]);
    assert!(matches!(request.resume(Bool(false)), Err(Error::Type)));
    assert_eq!(
        s.check("n"),
        Err(Error::Check {
            line: 1,
            issue: TypeIssue::Unbound
        })
    );
    let Step::Request(request) = s.start(code).unwrap() else {
        panic!()
    };
    let Step::Complete { value, .. } = request.resume(Int(17)).unwrap() else {
        panic!()
    };
    assert_eq!(value, Int(17));
    assert_eq!(s.check("n + 3"), Ok(Kind::Int));
}

#[test]
fn branch_and_loop_definite_assignment() {
    let s = Session::typed(10000, &[]).unwrap();
    for code in [
        "if True:\n    x = 0\nx",
        "for i in []:\n    x = 4\nx",
        "for i in [2]:\n    x = 4\ni",
        "if True:\n    x = 4\nif True:\n    print(x)",
        "for i in [1]:\n    if True:\n        x = 4\n    print(x)",
    ] {
        assert!(
            matches!(
                s.check(code),
                Err(Error::Check {
                    issue: TypeIssue::Unbound,
                    ..
                })
            ),
            "{code}"
        );
    }
    assert_eq!(s.check("if True:\n    x = 0\nx = 2\nx"), Ok(Kind::Int));
    assert_eq!(
        s.check("v = 0\nfor i in range(2):\n    v = v+i\nv"),
        Ok(Kind::Int)
    );
    assert!(s.check("a = 0\nif True:\n    a = [2]").is_err());
}

#[test]
fn check_operations_and_arity() {
    let s = Session::typed(5000, &[score_signature()]).unwrap();
    for code in [
        "sum(1)",
        "1[0]",
        "[1][False]",
        "if 1:\n    print(2)",
        "-[1]",
        "[False]",
        "1 < None",
        "print(1,2)",
        "range(True)",
        "score(2, False)",
        "score([2], 0)",
        "for i in 1:\n    print(i)",
        "print = 1",
        "score = 1",
        "x = unknown(1)",
    ] {
        assert!(matches!(s.check(code), Err(Error::Check { .. })), "{code}");
    }
    assert_eq!(
        s.check("score(1)"),
        Err(Error::Check {
            line: 1,
            issue: TypeIssue::Arity {
                expected: 2,
                actual: 1
            }
        })
    );
    assert_eq!(s.check("print(True)"), Ok(Kind::None));
    assert_eq!(s.check("range(3)"), Ok(Kind::List));
    assert_eq!(s.check("abs(-7) > max([1])"), Ok(Kind::Bool));
    assert_eq!(s.check("v = 1"), Ok(Kind::None));
}

#[test]
fn typed_recovery_preserves_contracts() {
    let mut s = Session::typed(5000, &[score_signature()]).unwrap();
    let Step::Request(r) = s.start("score(1,[2]) + score(3,[4])").unwrap() else {
        panic!()
    };
    let Step::Request(r) = r.resume(Int(9)).unwrap() else {
        panic!()
    };
    let bytes = r.snapshot().unwrap();
    assert!(Recovery::open(&bytes, 5000, &["score"]).is_err());
    assert!(Recovery::open_typed(&bytes, 5000, &[]).is_err());
    for changed in [
        Signature {
            result: Kind::Bool,
            ..score_signature()
        },
        Signature {
            args: &[Kind::List],
            ..score_signature()
        },
    ] {
        assert!(matches!(
            Recovery::open_typed(&bytes, 5000, &[changed]),
            Err(Error::Denied)
        ));
    }
    let mut restored = Recovery::open_typed(&bytes, 5000, &[score_signature()]).unwrap();
    let r = restored.recover_request().unwrap();
    assert_eq!(r.args(), &[Int(3), List(vec![4])]);
    let Step::Complete { value, .. } = r.resume(Int(5)).unwrap() else {
        panic!()
    };
    assert_eq!(value, Int(14));
    let mut copy = restored.into_session().unwrap();
    assert!(matches!(copy.start("score(1)"), Err(Error::Check { .. })));
}

#[test]
fn idle_typed_recovery_can_remove_tools() {
    let mut s = Session::typed(5000, &[score_signature()]).unwrap();
    s.bind("data", List(vec![1, 2])).unwrap();
    let bytes = s.snapshot().unwrap();
    let mut copy = Recovery::open_typed(&bytes, 5000, &[])
        .unwrap()
        .into_session()
        .unwrap();
    assert_eq!(run(&mut copy, "sum(data)"), Ok(Int(3)));
    assert!(copy.start("score(1,data)").is_err());
    assert!(Recovery::open_typed(&fresh().snapshot().unwrap(), 100000, &[]).is_err());
    assert!(Session::typed(10, &[score_signature(), score_signature()]).is_err());
}

#[test]
fn unchecked_mode_still_allows_dynamic_rebinding() {
    let mut s = fresh();
    let code = "x = True\nx = 3\nx";
    assert!(s.check(code).is_err());
    assert_eq!(run(&mut s, code), Ok(Int(3)));
    assert_eq!(s.check("1//0"), Ok(Kind::Int));
    assert_eq!(run(&mut s, "1//0"), Err(Error::Arithmetic));
}

#[test]
fn annotated_assignments() {
    let mut s = Session::typed(5000, &[score_signature()]).unwrap();
    let source = "xs: list[int] = [2,3]\nx: int = sum(xs)\ny: bool = x > 4\nz: None = None\ny";
    assert_eq!(s.check(source), Ok(Kind::Bool));
    assert_eq!(run(&mut s, source), Ok(Bool(true)));
    assert!(matches!(
        s.start("n: bool = score(1, xs)"),
        Err(Error::Check {
            line: 1,
            issue: TypeIssue::Expected {
                expected: Kind::Bool,
                actual: Kind::Int
            }
        })
    ));
    for invalid in ["x: str = 1", "x: list[bool] = []", "x: int", "x: = 1"] {
        assert_eq!(s.check(invalid), Err(Error::Syntax(1)));
    }
    assert_eq!(run(&mut fresh(), "x: int = False"), Err(Error::Type));
}
