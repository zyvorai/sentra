// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! Versioned snapshots for trusted host storage. Never deserialize executable
//! bytecode. Recompile the source and replay plain answers to recover a request.

use super::{
    name, Error, Kind, Request, Result, Session, Signature, Step, Value, BUILTINS, MAX_ITEMS,
    MAX_NAMES, MAX_SOURCE,
};
use std::collections::{BTreeMap, BTreeSet};

pub const MAX_SNAPSHOT: usize = 3 * 1024 * 1024;
const MAGIC: &[u8] = b"SPYC\x01";
const TYPED: &[u8] = b"SPYC\x02";
const INVALID: Error = Error::InvalidSnapshot;
type Bindings = BTreeMap<String, Value>;

// Adler-32 detects accidental damage. Authentication belongs to the storage layer.
fn checksum(bytes: &[u8]) -> u32 {
    let (mut a, mut b) = (1u32, 0u32);
    for &v in bytes {
        a = (a + u32::from(v)) % 65521;
        b = (b + a) % 65521;
    }
    (b << 16) | a
}

struct Writer(Vec<u8>);

impl Writer {
    fn count(&mut self, n: usize) {
        // Callers supply sizes already bounded by the interpreter.
        self.0.extend_from_slice(&(n as u32).to_le_bytes());
    }
    fn text(&mut self, s: &str) {
        self.count(s.len());
        self.0.extend_from_slice(s.as_bytes());
    }
    fn value(&mut self, v: &Value) {
        match v {
            Value::None => self.0.push(0),
            Value::Bool(false) => self.0.push(1),
            Value::Bool(true) => self.0.push(2),
            Value::Int(i) => {
                self.0.push(3);
                self.0.extend_from_slice(&i.to_le_bytes());
            }
            Value::List(items) => {
                self.0.push(4);
                self.count(items.len());
                for i in items {
                    self.0.extend_from_slice(&i.to_le_bytes());
                }
            }
        }
    }
    fn values(&mut self, values: &[Value]) {
        self.count(values.len());
        for v in values {
            self.value(v);
        }
    }
    fn bindings(&mut self, vars: &Bindings) {
        self.count(vars.len());
        for (k, v) in vars {
            self.text(k);
            self.value(v);
        }
    }
}

impl Session {
    /// Serialize committed state and the optional checkpoint for trusted storage.
    pub fn snapshot(&self) -> Result<Vec<u8>> {
        self.encode(None)
    }

    fn encode(&self, pending: Option<&Request<'_>>) -> Result<Vec<u8>> {
        let mut w = Writer(
            if self.contracts.is_some() {
                TYPED
            } else {
                MAGIC
            }
            .to_vec(),
        );
        w.count(self.remaining);
        w.count(self.tools.len());
        for tool in &self.tools {
            w.text(tool);
            if let Some(contracts) = &self.contracts {
                let (args, result) = contracts.get(tool).ok_or(INVALID)?;
                w.count(args.len());
                for kind in args {
                    w.0.push(*kind as u8);
                }
                w.0.push(*result as u8);
            }
        }
        w.bindings(&self.vars);
        w.0.push(u8::from(self.saved.is_some()));
        if let Some(saved) = &self.saved {
            w.bindings(saved);
        }
        w.0.push(u8::from(pending.is_some()));
        if let Some(req) = pending {
            w.text(&req.run.source);
            w.count(req.run.initial_fuel);
            w.values(&req.run.answers);
            w.text(req.name());
            w.values(req.args());
        }
        if w.0.len() + 4 > MAX_SNAPSHOT {
            return Err(Error::Limit);
        }
        let sum = checksum(&w.0);
        w.0.extend_from_slice(&sum.to_le_bytes());
        Ok(w.0)
    }
}

impl Request<'_> {
    /// Includes source, previous tool answers and the outstanding request.
    pub fn snapshot(&self) -> Result<Vec<u8>> {
        self.run.session.encode(Some(self))
    }
}

struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let (head, tail) = self.0.split_at_checked(n).ok_or(INVALID)?;
        self.0 = tail;
        Ok(head)
    }
    fn byte(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }
    fn flag(&mut self) -> Result<bool> {
        match self.byte()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(INVALID),
        }
    }
    fn count(&mut self, max: usize) -> Result<usize> {
        let n = u32::from_le_bytes(self.take(4)?.try_into().map_err(|_| INVALID)?) as usize;
        if n > max {
            return Err(INVALID);
        }
        Ok(n)
    }
    fn text(&mut self, max: usize) -> Result<String> {
        let n = self.count(max)?;
        Ok(std::str::from_utf8(self.take(n)?)
            .map_err(|_| INVALID)?
            .to_owned())
    }
    fn ident(&mut self) -> Result<String> {
        let k = self.text(48)?;
        if !name(&k) || BUILTINS.contains(&k.as_str()) {
            return Err(INVALID);
        }
        Ok(k)
    }
    fn integer(&mut self) -> Result<i64> {
        Ok(i64::from_le_bytes(
            self.take(8)?.try_into().map_err(|_| INVALID)?,
        ))
    }
    fn value(&mut self) -> Result<Value> {
        match self.byte()? {
            0 => Ok(Value::None),
            1 => Ok(Value::Bool(false)),
            2 => Ok(Value::Bool(true)),
            3 => Ok(Value::Int(self.integer()?)),
            4 => {
                let n = self.count(MAX_ITEMS)?;
                Ok(Value::List(
                    (0..n).map(|_| self.integer()).collect::<Result<_>>()?,
                ))
            }
            _ => Err(INVALID),
        }
    }
    fn values(&mut self, max: usize) -> Result<Vec<Value>> {
        (0..self.count(max)?).map(|_| self.value()).collect()
    }
    fn kind(&mut self) -> Result<Kind> {
        match self.byte()? {
            0 => Ok(Kind::None),
            1 => Ok(Kind::Bool),
            2 => Ok(Kind::Int),
            3 => Ok(Kind::List),
            _ => Err(INVALID),
        }
    }
    fn bindings(&mut self, tools: &BTreeSet<String>) -> Result<Bindings> {
        let mut vars = Bindings::new();
        for _ in 0..self.count(MAX_NAMES)? {
            let key = self.ident()?;
            if tools.contains(&key) || vars.insert(key, self.value()?).is_some() {
                return Err(INVALID);
            }
        }
        Ok(vars)
    }
}

struct Replay {
    source: String,
    initial: usize,
    answers: Vec<Value>,
    name: String,
    args: Vec<Value>,
}

/// A decoded session stays private until its pending call has been verified.
pub struct Recovery {
    session: Session,
    pending: Option<Replay>,
    ready: bool,
}

impl Recovery {
    /// Supply the host's current fuel ceiling and approved subset of original tools.
    /// A snapshot exceeding the ceiling is rejected. Never trust agent-supplied bytes.
    pub fn open(bytes: &[u8], max_remaining: usize, tools: &[&str]) -> Result<Self> {
        Self::decode(bytes, max_remaining, Session::new(1, tools)?)
    }

    /// Restore a checked session. Retained tools must have exactly the saved signatures.
    pub fn open_typed(bytes: &[u8], max_remaining: usize, tools: &[Signature<'_>]) -> Result<Self> {
        Self::decode(bytes, max_remaining, Session::typed(1, tools)?)
    }

    fn decode(bytes: &[u8], max_remaining: usize, mut session: Session) -> Result<Self> {
        if bytes.len() > MAX_SNAPSHOT || bytes.len() < MAGIC.len() + 4 {
            return Err(INVALID);
        }
        let (body, tail) = bytes.split_at(bytes.len() - 4);
        if checksum(body).to_le_bytes() != tail {
            return Err(INVALID);
        }
        let mut r = Reader(body);
        let magic = if session.contracts.is_some() {
            TYPED
        } else {
            MAGIC
        };
        if r.take(magic.len())? != magic {
            return Err(INVALID);
        }
        let remaining = r.count(1_000_000)?;
        if remaining > max_remaining {
            return Err(Error::Limit);
        }
        let mut original = BTreeSet::new();
        for _ in 0..r.count(32)? {
            let key = r.ident()?;
            if let Some(contracts) = &session.contracts {
                let args = (0..r.count(16)?)
                    .map(|_| r.kind())
                    .collect::<Result<Vec<_>>>()?;
                let result = r.kind()?;
                if let Some((expected, output)) = contracts.get(&key) {
                    if args != *expected || result != *output {
                        return Err(Error::Denied);
                    }
                }
            }
            if !original.insert(key) {
                return Err(INVALID);
            }
        }
        session.remaining = remaining;
        if !session.tools.is_subset(&original) {
            return Err(Error::Denied);
        }
        session.vars = r.bindings(&original)?;
        if r.flag()? {
            session.saved = Some(r.bindings(&original)?);
        }
        let pending = if r.flag()? {
            let replay = Replay {
                source: r.text(MAX_SOURCE)?,
                initial: r.count(1_000_000)?,
                answers: r.values(15)?,
                name: r.ident()?,
                args: r.values(16)?,
            };
            if replay.initial <= remaining {
                return Err(INVALID);
            }
            if !session.tools.contains(&replay.name) {
                return Err(Error::Denied);
            }
            Some(replay)
        } else {
            None
        };
        if !r.0.is_empty() {
            return Err(INVALID);
        }
        Ok(Self {
            session,
            ready: pending.is_none(),
            pending,
        })
    }

    pub fn is_pending(&self) -> bool {
        self.pending.is_some()
    }

    /// Rebuild the interrupted cell once. No earlier tool is dispatched again.
    /// A failed replay permanently prevents extracting the session.
    pub fn recover_request(&mut self) -> Result<Box<Request<'_>>> {
        let replay = self.pending.take().ok_or(INVALID)?;
        let remaining = self.session.remaining;
        self.session.remaining = replay.initial;
        let mut step = self.session.start(&replay.source)?;
        for answer in replay.answers {
            let Step::Request(req) = step else {
                return Err(INVALID);
            };
            step = req.resume(answer)?;
        }
        let Step::Request(req) = step else {
            return Err(INVALID);
        };
        if req.name() != replay.name
            || req.args() != replay.args
            || req.run.session.remaining != remaining
        {
            return Err(INVALID);
        }
        self.ready = true;
        Ok(req)
    }

    /// Dropping a recovered request rolls back the interrupted cell as usual.
    pub fn into_session(self) -> Result<Session> {
        if !self.ready {
            return Err(INVALID);
        }
        Ok(self.session)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seal(body: &mut Vec<u8>) {
        body.extend_from_slice(&checksum(body).to_le_bytes());
    }

    #[test]
    fn invalid_format_with_correct_checksum() {
        let bytes = Session::new(100, &[]).unwrap().snapshot().unwrap();
        let body = &bytes[..bytes.len() - 4];
        for pos in [4, 9, 13, 17, 18] {
            let mut invalid = body.to_vec();
            invalid[pos] = 255;
            seal(&mut invalid);
            assert!(Recovery::open(&invalid, 100, &[]).is_err());
        }
        let mut trailing = body.to_vec();
        trailing.push(0);
        seal(&mut trailing);
        assert!(Recovery::open(&trailing, 100, &[]).is_err());
    }

    #[test]
    fn replay_mismatches_never_expose_session() {
        let mut s = Session::new(500, &["ask"]).unwrap();
        let Step::Request(req) = s.start("ask(1)").unwrap() else {
            panic!()
        };
        let data = req.snapshot().unwrap();
        for field in [MAGIC.len(), data.len() - 5] {
            let mut body = data[..data.len() - 4].to_vec();
            body[field] ^= 1;
            seal(&mut body);
            let mut recovery = Recovery::open(&body, 500, &["ask"]).unwrap();
            assert!(matches!(
                recovery.recover_request(),
                Err(Error::InvalidSnapshot)
            ));
            assert!(recovery.into_session().is_err());
        }
    }
}
