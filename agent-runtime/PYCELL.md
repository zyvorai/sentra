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
the session exclusively. The manual API never invokes a host function.
The caller must enforce authorization, argument checks, any approvals,
timeouts and idempotency for real operations. Drop the request to reject it.
Bindings and buffered output commit on successful completion. An error or
rejection discards cell changes. Neither rollback nor restoring the one
in-memory checkpoint refunds work or undoes external side effects.

## Check a cell before execution

Use `Session::check` to infer the final expression type without running the
cell, requesting tools, changing bindings or spending execution fuel. The
caller should bound preview frequency. The example accepts a check-only flag.

```sh
printf 'xs: list[int] = [2, 3]\nsum(xs)\n' | cargo run --locked --example pycell -- --check
```

Use `Session::typed` to require analysis on every start. A signature declares
both the allowed tool name and its positional argument and result types.
Validate arguments and authorization in the host before performing any action.

```rust
use sentra_agent_runtime::pycell::{Error, Kind, Session, Signature, Step, Value};

fn checked_score() -> Result<Value, Error> {
    let tools = [Signature { name: "weight", args: &[Kind::Int], result: Kind::Int }];
    let mut session = Session::typed(5_000, &tools)?;
    let code = "xs: list[int] = [2, 3]\nn: int = weight(7)\nsum(xs) * n";
    assert_eq!(session.check(code)?, Kind::Int);
    let Step::Request(req) = session.start(code)? else { return Err(Error::Denied) };
    if req.name() != "weight" || req.args() != [Value::Int(7)] {
        return Err(Error::Denied);
    }
    let Step::Complete { value, .. } = req.resume(Value::Int(2))? else {
        return Err(Error::Denied);
    };
    Ok(value)
}
```

Analysis checks both reachable and unreachable statements. It conservatively
assumes that loops and conditional blocks can be skipped. Initialize names
before the block if you need them afterwards. A checked binding keeps one
type throughout a cell, including its initial value from earlier cells.
The host can replace bindings between cells. Supported assignment annotations
are `int`, `list[int]`, `bool` and `None`. They apply at the assignment.
Analysis reports the first type error with its one-based source line.
Arithmetic overflow, division by zero, bounds and fuel remain runtime checks.

`Session::new` retains dynamic execution. Annotations still enforce assignment
types at runtime. A preview on a dynamic session cannot infer external tool
signatures. Use a typed session to check those calls. An incorrect tool
answer ends a checked cell and discards its uncommitted bindings.

## Async host tools

Rust 1.85 or newer supports async closures for the host handler. Use a
typed session and write `await` before every external call. The interpreter
checks the full cell before dispatch, including code inside skipped blocks.
Built-ins are synchronous. Host requests run sequentially in expression
order. This subset does not implement Python coroutines or asyncio.

```rust
use sentra_agent_runtime::pycell::{Completion, Error, Kind, Session, Signature, Value};

async fn total() -> Result<Completion, Error> {
    let tools = [Signature { name: "price", args: &[Kind::Int], result: Kind::Int }];
    let mut session = Session::typed(5_000, &tools)?;
    let source = "await price(1) + await price(2)";
    assert_eq!(session.check_async(source)?, Kind::Int);
    session.run_async(source, async |req| {
        match (req.name(), req.args()) {
            ("price", [Value::Int(1)]) => Ok(Value::Int(12)),
            ("price", [Value::Int(2)]) => Ok(Value::Int(30)),
            _ => Err(Error::Denied),
        }
    }).await
}
```

Poll the returned future on your executor. The interpreter yields after
256 instructions or a tool response. A pending handler must arrange its own
wake-up. Keep handlers nonblocking and apply host timeouts. Work units bound
interpreter work and do not measure time waiting for tools. Dropping the
future discards local cell changes and buffered output. It cannot reverse
an external operation or restore spent work units.

For recovery, persist req.snapshot() before an external effect. Associate
req.ordinal() with a unique host cell ID and the operation record. Ordinals
start at one in each cell. Restore with Recovery::open_typed and verify the
pending request. Pass its confirmed answer to req.resume_async(answer,
handler). Only later requests go to that handler. Manual start and resume
remain available to hosts that manage suspension themselves.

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
  dictionaries, user functions or full Python compatibility.
  Static checks are optional.
  Keep FluxVM isolation for workloads requiring a system security boundary.

## Restart across processes

Run the two-process example from the agent-runtime directory. The first
process answers one price request and writes the second suspension to a
pipe. The second process verifies the pending call, answers it and prints 42.

~~~sh
cargo build --locked --example pycell_restart
./target/debug/examples/pycell_restart save | ./target/debug/examples/pycell_restart resume
~~~

Use Session::snapshot between cells or Request::snapshot while paused.
The caller owns persistence. Store bytes privately and atomically with the
session identity, generation, remaining budget and approval record. Snapshots
include bindings, the optional checkpoint, tool names and remaining fuel.
A suspended snapshot also contains source, the original cell budget, prior
answers and the outstanding request. These may contain sensitive data.

1. Pass trusted bytes, the host's remaining fuel ceiling and currently
   authorized tool names to Recovery::open. A higher stored balance or any
   tool outside the original allowlist fails. The host may narrow permissions.
2. If is_pending returns false, use into_session directly. Otherwise call
   recover_request once. The interpreter recompiles and replays the cell
   with recorded answers, without dispatching tools or publishing output.
   The pending name, arguments and remaining work must match. Removing a
   required tool blocks recovery. Discard a recovery object after any error.
3. Confirm the recovered request against the host's current authorization
   and prior operation history. Supply a recorded answer if the operation
   already ran. Resume or drop the request, then use into_session when no
   request is outstanding.

Dynamic snapshots keep version 1. Checked snapshots use version 2 and
require Recovery::open_typed with the same signatures for retained tools.
The host can remove tools but cannot change their types or switch modes
during restoration. Both formats accept up to 3 MiB. The checksum detects accidental damage only.
Never load snapshots supplied by an agent or an untrusted store. The host
must authenticate storage, reject stale generations and coordinate consumers.
Opening the same bytes twice can produce two pending requests. A snapshot
does not enforce exactly-once delivery. Budget replay CPU separately at the
host. Each recovery can redo up to one cell's original work. Use the same
interpreter version for both processes.
