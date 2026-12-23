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
