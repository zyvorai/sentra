# Native Python cells

The Rust module `sentra_agent_runtime::pycell` interprets a small Python
subset directly. It uses the Rust standard library and has no Python,
Monty or third-party runtime dependency. It is an opt-in library for
bounded calculations. The existing agent deployment paths are unchanged.

From the agent-runtime directory, try a cell without host tools.

```sh
cargo run --locked --example pycell <<'PY'
total = 0
for x in range(10):
    if x % 2 == 0:
        total = total + x
total
PY
```

This prints 20. Run the interpreter tests independently with
`rustc --edition 2021 --test src/pycell.rs -o /tmp/pycell-tests && /tmp/pycell-tests`.

## Host API

Use a separate session for each trust boundary. Bind plain values and name
only the operations the caller is allowed to request. Inspect the arguments
before answering each request. This example answers from a local fixture.

```rust
use sentra_agent_runtime::pycell::{Error, Session, Step, Value};

fn score() -> Result<Value, Error> {
    let mut session = Session::new(20_000, &["weight"])?;
    session.bind("counts", Value::List(vec![3, 5, 8]))?;
    session.checkpoint()?;
    let mut step = session.start("score = sum(counts) * weight(7)\nscore")?;
    loop {
        match step {
            Step::Complete { value, .. } => return Ok(value),
            Step::Request(request) => {
                if request.name() != "weight" || request.args() != [Value::Int(7)] {
                    return Err(Error::Denied);
                }
                step = request.resume(Value::Int(2))?;
            }
        }
    }
}
```

A pending request owns a single-use in-memory continuation and borrows
the session exclusively. The interpreter never invokes a host function.
The caller must enforce authorization, argument checks, any approvals,
timeouts and idempotency for real operations. Drop the request to reject it.
Bindings and buffered output commit on successful completion. An error or
rejection discards cell changes. Neither rollback nor restoring the one
in-memory checkpoint refunds work or undoes external side effects.

## Language and limits

- Use one statement per line and four spaces per block. Assign names,
  iterate lists with `for`, and use boolean expressions with `if`.
  The last top-level expression is the result.
- Values are signed 64-bit integers, booleans, None and flat integer lists.
  Integer arithmetic supports checked addition, subtraction, multiplication,
  floor division and modulo. Comparisons take two integers. Lists support
  integer indexing including negative indices.
- Built-ins accept one argument each. Use `sum`, `min`, `max`, `len`,
  `abs`, `print` and `range(n)`. Range materializes an integer list.
- Each cell accepts 8 KiB of source, 4 KiB of captured print output, 24
  levels of block nesting and 24 levels of expression recursion. Lists
  and the evaluation stack are bounded to 1,024 entries. A session holds
  up to 128 bindings and 32 tool names. A cell may request at most 16
  calls with up to 16 positional arguments each.
- Use up to one million work units per session. Source bytes, instructions,
  copied values and tool responses consume work. This is a logical budget,
  not a wall-clock or process memory guarantee.
- No imports, attribute access, file or network primitives, strings,
  dictionaries, user functions, async execution or full Python compatibility.
  Types are checked at execution. There is no serialized continuation format.
  Keep FluxVM isolation for workloads requiring a system security boundary.
