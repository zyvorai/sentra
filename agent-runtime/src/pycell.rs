// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! A small Python subset for agent calculations. No host evaluation or implicit I/O.
//! A cell commits its bindings only on success. A suspended run exclusively borrows
//! the session. Dropping it rejects the tool request and discards local changes.

use std::collections::{BTreeMap, BTreeSet};

#[path = "pycell_snapshot.rs"]
mod snapshot;
pub use snapshot::{Recovery, MAX_SNAPSHOT};

#[path = "pycell_types.rs"]
mod types;
pub use types::{Kind, Signature, TypeIssue};

#[path = "pycell_async.rs"]
mod asynchronous;
pub use asynchronous::Completion;

pub const MAX_SOURCE: usize = 8192;
const MAX_ITEMS: usize = 1024;
const MAX_NAMES: usize = 128;
const MAX_DEPTH: usize = 24;
const BUILTINS: &[&str] = &["range", "sum", "min", "max", "len", "print", "abs"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Value {
    Int(i64),
    List(Vec<i64>),
    Bool(bool),
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    Syntax(usize),
    Limit,
    UnknownName,
    Denied,
    Type,
    Arithmetic,
    InvalidSnapshot,
    Check { line: usize, issue: TypeIssue },
    Index,
}

type Result<T> = std::result::Result<T, Error>;

impl Value {
    fn int(self) -> Result<i64> {
        match self {
            Self::Int(n) => Ok(n),
            _ => Err(Error::Type),
        }
    }
    fn list(self) -> Result<Vec<i64>> {
        match self {
            Self::List(v) => Ok(v),
            _ => Err(Error::Type),
        }
    }
    fn cost(&self) -> Result<usize> {
        match self {
            Self::List(v) if v.len() > MAX_ITEMS => Err(Error::Limit),
            Self::List(v) => Ok(1 + v.len()),
            _ => Ok(1),
        }
    }
}

#[derive(Debug)]
enum Op {
    Push(Value),
    Load(String),
    Store(String),
    AssertKind(Kind),
    Discard,
    Binary(String),
    Negate,
    List(usize),
    Index,
    Call(String, usize, bool),
    Branch(usize),
    Iter,
    Next(String, usize),
    Jump(usize),
}

fn name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 48
        && !s.starts_with("__")
        && !s.as_bytes()[0].is_ascii_digit()
        && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        && !matches!(
            s,
            "True"
                | "False"
                | "None"
                | "for"
                | "in"
                | "if"
                | "else"
                | "while"
                | "import"
                | "from"
                | "def"
                | "class"
                | "return"
                | "lambda"
                | "and"
                | "or"
                | "not"
                | "break"
                | "continue"
                | "pass"
                | "with"
                | "as"
                | "async"
                | "await"
                | "yield"
                | "try"
                | "raise"
                | "except"
                | "finally"
                | "global"
                | "nonlocal"
                | "del"
                | "assert"
                | "elif"
                | "is"
        )
}

fn tokens(mut line: &str, number: usize) -> Result<Vec<&str>> {
    let mut out = Vec::new();
    while !line.is_empty() {
        let byte = line.as_bytes()[0];
        let n = if byte.is_ascii_alphanumeric() || byte == b'_' {
            line.bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_')
                .count()
        } else if ["//", "==", "!=", "<=", ">="]
            .iter()
            .any(|s| line.starts_with(*s))
        {
            2
        } else if b"()+-*,%[]=:<>".contains(&byte) {
            1
        } else {
            return Err(Error::Syntax(number));
        };
        out.push(&line[..n]);
        line = line[n..].trim_start_matches(' ');
    }
    Ok(out)
}

struct Expr<'a, 'b> {
    rest: &'a [&'a str],
    ops: &'b mut Vec<Op>,
    line: usize,
}

impl<'a> Expr<'a, '_> {
    fn take(&mut self) -> Result<&'a str> {
        let (token, rest) = self.rest.split_first().ok_or(Error::Syntax(self.line))?;
        self.rest = rest;
        Ok(token)
    }
    fn eat(&mut self, s: &str) -> bool {
        if self.rest.first() == Some(&s) {
            self.rest = &self.rest[1..];
            true
        } else {
            false
        }
    }
    fn expect(&mut self, s: &str) -> Result<()> {
        if self.eat(s) {
            Ok(())
        } else {
            Err(Error::Syntax(self.line))
        }
    }
    fn args(&mut self, end: &str, depth: usize) -> Result<usize> {
        let mut n = 0;
        while !self.eat(end) {
            if n == MAX_ITEMS {
                return Err(Error::Limit);
            }
            self.parse(0, depth + 1)?;
            n += 1;
            if !self.eat(",") {
                self.expect(end)?;
                break;
            }
        }
        Ok(n)
    }
    fn parse(&mut self, min: u8, depth: usize) -> Result<()> {
        if depth > MAX_DEPTH {
            return Err(Error::Limit);
        }
        let first = self.take()?;
        match first {
            "(" => {
                self.parse(0, depth + 1)?;
                self.expect(")")?;
            }
            "-" => {
                self.parse(4, depth + 1)?;
                self.ops.push(Op::Negate);
            }
            "[" => {
                let count = self.args("]", depth)?;
                self.ops.push(Op::List(count));
            }
            "True" | "False" => self.ops.push(Op::Push(Value::Bool(first == "True"))),
            "None" => self.ops.push(Op::Push(Value::None)),
            "await" => {
                let tool = self.take()?;
                if !name(tool) || BUILTINS.contains(&tool) {
                    return Err(Error::Syntax(self.line));
                }
                self.expect("(")?;
                let count = self.args(")", depth)?;
                self.ops.push(Op::Call(tool.into(), count, true));
            }
            s if name(s) => {
                if self.eat("(") {
                    let count = self.args(")", depth)?;
                    self.ops.push(Op::Call(s.into(), count, false));
                } else {
                    self.ops.push(Op::Load(s.into()));
                }
            }
            s => {
                let n = s.parse::<i64>().map_err(|_| Error::Syntax(self.line))?;
                self.ops.push(Op::Push(Value::Int(n)));
            }
        }
        let mut compared = false;
        while let Some(&token) = self.rest.first() {
            let prec = match token {
                "==" | "!=" | "<" | ">" | "<=" | ">=" => 1,
                "+" | "-" => 2,
                "*" | "//" | "%" => 3,
                "[" => 5,
                _ => break,
            };
            if prec < min {
                break;
            }
            self.take()?;
            if token == "[" {
                self.parse(0, depth + 1)?;
                self.expect("]")?;
                self.ops.push(Op::Index);
            } else {
                if prec == 1 && compared {
                    return Err(Error::Syntax(self.line));
                }
                compared |= prec == 1;
                self.parse(prec + 1, depth + 1)?;
                self.ops.push(Op::Binary(token.into()));
            }
        }
        Ok(())
    }
}

struct Line<'a> {
    number: usize,
    indent: usize,
    words: Vec<&'a str>,
}

fn block(
    lines: &[Line<'_>],
    index: &mut usize,
    depth: usize,
    ops: &mut Vec<Op>,
    locations: &mut Vec<(usize, usize)>,
) -> Result<()> {
    if depth > MAX_DEPTH {
        return Err(Error::Limit);
    }
    let start = *index;
    while let Some(line) = lines.get(*index) {
        if line.indent < depth * 4 {
            break;
        }
        let bad = Error::Syntax(line.number);
        if line.indent != depth * 4 {
            return Err(bad);
        }
        locations.push((ops.len(), line.number));
        *index += 1;
        let mut expr = Expr {
            rest: &line.words,
            ops,
            line: line.number,
        };
        let is_loop = expr.eat("for");
        if is_loop || expr.eat("if") {
            let binding = if is_loop {
                let var = expr.take()?;
                if !name(var) {
                    return Err(bad);
                }
                expr.expect("in")?;
                Some(var)
            } else {
                None
            };
            expr.parse(0, 0)?;
            expr.expect(":")?;
            if !expr.rest.is_empty() {
                return Err(bad);
            }
            if is_loop {
                ops.push(Op::Iter);
            }
            let jump = ops.len();
            ops.push(Op::Branch(0));
            block(lines, index, depth + 1, ops, locations)?;
            if let Some(var) = binding {
                ops.push(Op::Jump(jump));
                ops[jump] = Op::Next(var.into(), ops.len());
            } else {
                ops[jump] = Op::Branch(ops.len());
            }
        } else {
            let mut annotation = None;
            let target = if matches!(expr.rest.get(1).copied(), Some("=" | ":")) {
                let var = expr.take()?;
                if !name(var) {
                    return Err(bad);
                }
                if expr.eat(":") {
                    annotation = Some(match expr.take()? {
                        "int" => Kind::Int,
                        "bool" => Kind::Bool,
                        "None" => Kind::None,
                        "list" => {
                            expr.expect("[")?;
                            expr.expect("int")?;
                            expr.expect("]")?;
                            Kind::List
                        }
                        _ => return Err(bad),
                    });
                }
                expr.expect("=")?;
                Some(var)
            } else {
                None
            };
            expr.parse(0, 0)?;
            if !expr.rest.is_empty() {
                return Err(bad);
            }
            if let Some(kind) = annotation {
                ops.push(Op::AssertKind(kind));
            }
            if let Some(var) = target {
                ops.push(Op::Store(var.into()));
            } else if depth > 0 || *index < lines.len() {
                ops.push(Op::Discard);
            }
        }
    }
    if start == *index {
        return Err(Error::Syntax(lines[start.saturating_sub(1)].number));
    }
    Ok(())
}

struct Program {
    ops: Vec<Op>,
    locations: Vec<(usize, usize)>,
}

fn compile(source: &str) -> Result<Program> {
    if source.len() > MAX_SOURCE {
        return Err(Error::Limit);
    }
    let mut lines = Vec::new();
    for (i, raw) in source.lines().enumerate() {
        let code = raw.split('#').next().unwrap_or_default();
        let content = code.trim_start_matches(' ');
        if content.is_empty() {
            continue;
        }
        lines.push(Line {
            number: i + 1,
            indent: code.len() - content.len(),
            words: tokens(content, i + 1)?,
        });
    }
    if lines.is_empty() {
        return Err(Error::Syntax(1));
    }
    let mut ops = Vec::new();
    let mut index = 0;
    let mut locations = Vec::new();
    block(&lines, &mut index, 0, &mut ops, &mut locations)?;
    Ok(Program { ops, locations })
}

fn binary(a: i64, op: &str, b: i64) -> Result<Value> {
    use Value::{Bool, Int};
    let n = match op {
        "+" => a.checked_add(b),
        "-" => a.checked_sub(b),
        "*" => a.checked_mul(b),
        "//" | "%" => {
            let q = a.checked_div(b).ok_or(Error::Arithmetic)?;
            let r = a.checked_rem(b).ok_or(Error::Arithmetic)?;
            let adjust = r != 0 && (r < 0) != (b < 0);
            if op == "//" {
                if adjust {
                    q.checked_sub(1)
                } else {
                    Some(q)
                }
            } else if adjust {
                r.checked_add(b)
            } else {
                Some(r)
            }
        }
        "==" => return Ok(Bool(a == b)),
        "!=" => return Ok(Bool(a != b)),
        "<" => return Ok(Bool(a < b)),
        ">" => return Ok(Bool(a > b)),
        "<=" => return Ok(Bool(a <= b)),
        ">=" => return Ok(Bool(a >= b)),
        _ => return Err(Error::Type),
    };
    n.map(Int).ok_or(Error::Arithmetic)
}

/// One trusted caller owns the inputs, tool allowlist and cumulative work budget.
pub struct Session {
    vars: BTreeMap<String, Value>,
    saved: Option<BTreeMap<String, Value>>,
    tools: BTreeSet<String>,
    contracts: Option<types::Contracts>,
    remaining: usize,
}

impl Session {
    pub fn new(fuel: usize, tools: &[&str]) -> Result<Self> {
        if fuel == 0 || fuel > 1_000_000 || tools.len() > 32 {
            return Err(Error::Limit);
        }
        if tools.iter().any(|s| !name(s) || BUILTINS.contains(s)) {
            return Err(Error::Denied);
        }
        Ok(Self {
            vars: BTreeMap::new(),
            saved: None,
            contracts: None,
            tools: tools.iter().map(|s| s.to_string()).collect(),
            remaining: fuel,
        })
    }
    pub fn bind(&mut self, key: &str, value: Value) -> Result<()> {
        if !name(key) || self.tools.contains(key) || BUILTINS.contains(&key) {
            return Err(Error::Denied);
        }
        store(&mut self.vars, key, value)
    }
    /// Save one in-memory copy of the committed bindings for this session.
    pub fn checkpoint(&mut self) -> Result<()> {
        charge(&mut self.remaining, 1)?;
        for v in self.vars.values() {
            charge(&mut self.remaining, v.cost()?)?;
        }
        self.saved = Some(self.vars.clone());
        Ok(())
    }

    /// Consume the checkpoint without restoring fuel or changing permissions.
    pub fn restore(&mut self) -> bool {
        if let Some(vars) = self.saved.take() {
            self.vars = vars;
            true
        } else {
            false
        }
    }

    pub fn remaining(&self) -> usize {
        self.remaining
    }

    pub fn start(&mut self, source: &str) -> Result<Step<'_>> {
        self.prepare(source)?.drive()
    }

    fn prepare(&mut self, source: &str) -> Result<Run<'_>> {
        if source.len() > MAX_SOURCE {
            return Err(Error::Limit);
        }
        let initial_fuel = self.remaining;
        charge(&mut self.remaining, 1 + source.len())?;
        let program = compile(source)?;
        if self.contracts.is_some() {
            self.analyze(&program)?;
        }
        let ops = program.ops;
        // Reject unknown calls throughout the cell before exposing the first request.
        for op in &ops {
            match op {
                Op::Call(s, _, _) if !BUILTINS.contains(&s.as_str()) && !self.tools.contains(s) => {
                    return Err(Error::Denied)
                }
                Op::Store(s) | Op::Next(s, _)
                    if BUILTINS.contains(&s.as_str()) || self.tools.contains(s) =>
                {
                    return Err(Error::Denied)
                }
                _ => {}
            }
        }
        for v in self.vars.values() {
            charge(&mut self.remaining, v.cost()?)?;
        }
        let vars = self.vars.clone();
        Ok(Run {
            session: self,
            vars,
            ops,
            pc: 0,
            stack: vec![],
            iters: vec![],
            output: String::new(),
            source: source.to_owned(),
            initial_fuel,
            answers: Vec::new(),
        })
    }
}

fn charge(left: &mut usize, n: usize) -> Result<()> {
    if n > *left {
        *left = 0;
        return Err(Error::Limit);
    }
    *left -= n;
    Ok(())
}

fn store(vars: &mut BTreeMap<String, Value>, key: &str, v: Value) -> Result<()> {
    v.cost()?;
    if vars.len() >= MAX_NAMES && !vars.contains_key(key) {
        return Err(Error::Limit);
    }
    vars.insert(key.into(), v);
    Ok(())
}

pub enum Step<'a> {
    Complete { value: Value, output: String },
    Request(Box<Request<'a>>),
}

/// Single-use, in-memory continuation. Only the host can supply the result.
/// Call arguments are untrusted data and require application-level review.
pub struct Request<'a> {
    name: String,
    args: Vec<Value>,
    run: Run<'a>,
}
impl<'a> Request<'a> {
    pub fn name(&self) -> &str {
        &self.name
    }
    pub fn args(&self) -> &[Value] {
        &self.args
    }
    pub fn resume(self, value: Value) -> Result<Step<'a>> {
        self.answer(value)?.drive()
    }

    fn answer(mut self, value: Value) -> Result<Run<'a>> {
        if let Some(contracts) = &self.run.session.contracts {
            if contracts.get(&self.name).ok_or(Error::Denied)?.1 != value.kind() {
                return Err(Error::Type);
            }
        }
        charge(&mut self.run.session.remaining, value.cost()?)?;
        self.run.answers.push(value.clone());
        self.run.stack.push(value);
        Ok(self.run)
    }
}

struct Run<'a> {
    session: &'a mut Session,
    vars: BTreeMap<String, Value>,
    ops: Vec<Op>,
    pc: usize,
    stack: Vec<Value>,
    iters: Vec<std::vec::IntoIter<i64>>,
    output: String,
    source: String,
    initial_fuel: usize,
    answers: Vec<Value>,
}

fn pop(stack: &mut Vec<Value>) -> Result<Value> {
    stack.pop().ok_or(Error::Type)
}

fn builtin(name: &str, mut args: Vec<Value>, out: &mut String, fuel: &mut usize) -> Result<Value> {
    if args.len() != 1 {
        return Err(Error::Type);
    }
    let v = pop(&mut args)?;
    charge(fuel, v.cost()?)?;
    let n = match name {
        "print" => {
            let line = match v {
                Value::Bool(true) => "True".into(),
                Value::Bool(false) => "False".into(),
                Value::None => "None".into(),
                Value::Int(n) => n.to_string(),
                Value::List(l) => format!("{l:?}"),
            };
            if out.len() + line.len() + 1 > 4096 {
                return Err(Error::Limit);
            }
            charge(fuel, line.len())?;
            out.push_str(&line);
            out.push('\n');
            return Ok(Value::None);
        }
        "range" => {
            let end = v.int()?.max(0);
            if end > MAX_ITEMS as i64 {
                return Err(Error::Limit);
            }
            charge(fuel, end as usize)?;
            return Ok(Value::List((0..end).collect()));
        }
        "len" => v.list()?.len() as i64,
        "abs" => v.int()?.checked_abs().ok_or(Error::Arithmetic)?,
        "sum" => v
            .list()?
            .into_iter()
            .try_fold(0i64, i64::checked_add)
            .ok_or(Error::Arithmetic)?,
        "min" => v.list()?.into_iter().min().ok_or(Error::Type)?,
        "max" => v.list()?.into_iter().max().ok_or(Error::Type)?,
        _ => return Err(Error::Denied),
    };
    Ok(Value::Int(n))
}

enum Progress<'a> {
    Yield(Run<'a>),
    Ready(Step<'a>),
}

impl<'a> Run<'a> {
    fn drive(mut self) -> Result<Step<'a>> {
        loop {
            match self.advance(usize::MAX)? {
                Progress::Ready(step) => return Ok(step),
                Progress::Yield(run) => self = run,
            }
        }
    }

    fn advance(mut self, mut quota: usize) -> Result<Progress<'a>> {
        while let Some(op) = self.ops.get(self.pc) {
            if quota == 0 {
                return Ok(Progress::Yield(self));
            }
            quota -= 1;
            let fuel = &mut self.session.remaining;
            charge(fuel, 1)?;
            self.pc += 1;
            let stack = &mut self.stack;
            if stack.len() > MAX_ITEMS {
                return Err(Error::Limit);
            }
            match op {
                Op::Push(v) => stack.push(v.clone()),
                Op::Load(k) => {
                    let v = self.vars.get(k).ok_or(Error::UnknownName)?;
                    charge(fuel, v.cost()?)?;
                    stack.push(v.clone());
                }
                Op::AssertKind(expected) => {
                    if stack.last().ok_or(Error::Type)?.kind() != *expected {
                        return Err(Error::Type);
                    }
                }
                Op::Store(k) => store(&mut self.vars, k, pop(stack)?)?,
                Op::Discard => {
                    pop(stack)?;
                }
                Op::Negate => {
                    let n = pop(stack)?.int()?.checked_neg().ok_or(Error::Arithmetic)?;
                    stack.push(Value::Int(n));
                }
                Op::Binary(op) => {
                    let b = pop(stack)?.int()?;
                    let a = pop(stack)?.int()?;
                    stack.push(binary(a, op, b)?);
                }
                Op::List(n) | Op::Call(_, n, _) => {
                    let items = stack.split_off(stack.len().checked_sub(*n).ok_or(Error::Type)?);
                    if let Op::Call(k, _, _) = op {
                        if BUILTINS.contains(&k.as_str()) {
                            stack.push(builtin(k, items, &mut self.output, fuel)?);
                        } else {
                            if self.answers.len() >= 16 || items.len() > 16 {
                                return Err(Error::Limit);
                            }
                            return Ok(Progress::Ready(Step::Request(Box::new(Request {
                                name: k.clone(),
                                args: items,
                                run: self,
                            }))));
                        }
                    } else {
                        stack.push(Value::List(
                            items.into_iter().map(Value::int).collect::<Result<_>>()?,
                        ));
                    }
                }
                Op::Index => {
                    let i = pop(stack)?.int()?;
                    let list = pop(stack)?.list()?;
                    let index = if i < 0 { i + list.len() as i64 } else { i };
                    let j = usize::try_from(index).map_err(|_| Error::Index)?;
                    stack.push(Value::Int(*list.get(j).ok_or(Error::Index)?));
                }
                Op::Branch(end) => match pop(stack)? {
                    Value::Bool(false) => self.pc = *end,
                    Value::Bool(true) => {}
                    _ => return Err(Error::Type),
                },
                Op::Iter => self.iters.push(pop(stack)?.list()?.into_iter()),
                Op::Next(k, end) => {
                    if let Some(n) = self.iters.last_mut().ok_or(Error::Type)?.next() {
                        store(&mut self.vars, k, Value::Int(n))?;
                    } else {
                        self.iters.pop();
                        self.pc = *end;
                    }
                }
                Op::Jump(target) => self.pc = *target,
            }
        }
        self.session.vars = self.vars;
        Ok(Progress::Ready(Step::Complete {
            value: self.stack.pop().unwrap_or(Value::None),
            output: self.output,
        }))
    }
}

#[cfg(test)]
#[path = "pycell_tests.rs"]
mod tests;
