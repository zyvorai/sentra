// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
//! One bounded cell from stdin, with no host tools.
use sentra_agent_runtime::pycell::{Error, Session, Step, Value, MAX_SOURCE};
use std::io::{self, Read};

fn main() -> Result<(), Error> {
    let mut code = String::new();
    io::stdin()
        .take((MAX_SOURCE + 1) as u64)
        .read_to_string(&mut code)
        .map_err(|_| Error::Syntax(1))?;
    let mut session = Session::new(100_000, &[])?;
    match std::env::args().nth(1).as_deref() {
        Some("--check") => {
            println!("{:?}", session.check(&code)?);
            return Ok(());
        }
        Some(_) => return Err(Error::Denied),
        None => {}
    }
    let Step::Complete { value, output } = session.start(&code)? else {
        return Err(Error::Denied);
    };
    print!("{output}");
    match value {
        Value::Int(n) => println!("{n}"),
        Value::List(v) => println!("{v:?}"),
        Value::Bool(b) => println!("{}", if b { "True" } else { "False" }),
        Value::None => {}
    }
    Ok(())
}
