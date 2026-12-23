// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
//! Pipe a trusted snapshot from one process into a second process.
use sentra_agent_runtime::pycell::{Error, Recovery, Session, Step, Value, MAX_SNAPSHOT};
use std::io::{self, Read, Write};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    match std::env::args().nth(1).as_deref() {
        Some("save") => {
            let bytes = save().map_err(|e| format!("save failed: {e:?}"))?;
            io::stdout().write_all(&bytes)?;
        }
        Some("resume") => {
            let mut bytes = Vec::new();
            io::stdin()
                .take((MAX_SNAPSHOT + 1) as u64)
                .read_to_end(&mut bytes)?;
            let result = resume(&bytes).map_err(|e| format!("resume failed: {e:?}"))?;
            println!("{result}");
        }
        _ => return Err("expected save or resume".into()),
    }
    Ok(())
}

fn save() -> Result<Vec<u8>, Error> {
    let mut session = Session::new(5000, &["price"])?;
    let Step::Request(first) = session.start("total = price(1) + price(2)\ntotal")? else {
        return Err(Error::Denied);
    };
    if first.name() != "price" || first.args() != [Value::Int(1)] {
        return Err(Error::Denied);
    }
    let Step::Request(second) = first.resume(Value::Int(12))? else {
        return Err(Error::Denied);
    };
    second.snapshot()
}

fn resume(bytes: &[u8]) -> Result<i64, Error> {
    let mut recovery = Recovery::open(bytes, 5000, &["price"])?;
    let pending = recovery.recover_request()?;
    if pending.name() != "price" || pending.args() != [Value::Int(2)] {
        return Err(Error::Denied);
    }
    let Step::Complete {
        value: Value::Int(total),
        ..
    } = pending.resume(Value::Int(30))?
    else {
        return Err(Error::Denied);
    };
    let _session = recovery.into_session()?;
    Ok(total)
}
