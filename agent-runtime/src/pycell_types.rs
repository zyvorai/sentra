// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
//! Static analysis for the structured instruction stream produced by the cell parser.
use super::{compile, Error, Op, Program, Result, Session, Value, MAX_NAMES};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Kind {
    None = 0,
    Bool = 1,
    Int = 2,
    List = 3,
}

impl Value {
    pub fn kind(&self) -> Kind {
        match self {
            Self::None => Kind::None,
            Self::Bool(_) => Kind::Bool,
            Self::Int(_) => Kind::Int,
            Self::List(_) => Kind::List,
        }
    }
}

pub struct Signature<'a> {
    pub name: &'a str,
    pub args: &'a [Kind],
    pub result: Kind,
}

pub(super) type Contracts = BTreeMap<String, (Vec<Kind>, Kind)>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TypeIssue {
    Expected { expected: Kind, actual: Kind },
    Arity { expected: usize, actual: usize },
    Unbound,
    MissingSignature,
    ReservedName,
    TooManyNames,
}

fn expect(expected: Kind, actual: Kind) -> std::result::Result<(), TypeIssue> {
    if expected == actual {
        Ok(())
    } else {
        Err(TypeIssue::Expected { expected, actual })
    }
}

fn call(
    name: &str,
    args: &[Kind],
    contracts: Option<&Contracts>,
) -> std::result::Result<Kind, TypeIssue> {
    use Kind::{Int, List};
    let (params, result): (&[Kind], Kind) = match name {
        "sum" | "min" | "max" | "len" => (&[List], Int),
        "abs" => (&[Int], Int),
        "range" => (&[Int], List),
        "print" if args.len() == 1 => return Ok(Kind::None),
        "print" => {
            return Err(TypeIssue::Arity {
                expected: 1,
                actual: args.len(),
            })
        }
        _ => {
            let (params, result) = contracts
                .and_then(|c| c.get(name))
                .ok_or(TypeIssue::MissingSignature)?;
            (params, *result)
        }
    };
    if params.len() != args.len() {
        return Err(TypeIssue::Arity {
            expected: params.len(),
            actual: args.len(),
        });
    }
    for (&wanted, &got) in params.iter().zip(args) {
        expect(wanted, got)?;
    }
    Ok(result)
}

impl Session {
    /// Every start on this session checks the entire program before execution.
    pub fn typed(fuel: usize, tools: &[Signature<'_>]) -> Result<Self> {
        if tools.len() > 32 {
            return Err(Error::Limit);
        }
        let names: Vec<_> = tools.iter().map(|s| s.name).collect();
        let mut session = Self::new(fuel, &names)?;
        let mut contracts = Contracts::new();
        for tool in tools {
            if tool.args.len() > 16 {
                return Err(Error::Limit);
            }
            if contracts
                .insert(tool.name.into(), (tool.args.to_vec(), tool.result))
                .is_some()
            {
                return Err(Error::Denied);
            }
        }
        session.contracts = Some(contracts);
        Ok(session)
    }

    /// Preview without changing state, consuming fuel or producing tool requests.
    pub fn check(&self, source: &str) -> Result<Kind> {
        self.analyze(&compile(source)?)
    }

    pub(super) fn analyze(&self, program: &Program) -> Result<Kind> {
        use Kind::{Bool, Int, List};
        // Each binding has one type in this cell. A name introduced in an
        // optional block is only definite until that block ends.
        let mut names: BTreeMap<&str, (Kind, usize)> = self
            .vars
            .iter()
            .map(|(k, v)| (k.as_str(), (v.kind(), 0)))
            .collect();
        let mut ends: Vec<usize> = Vec::new();
        let mut stack = Vec::new();
        let mut loc = 0;
        for (pc, op) in program.ops.iter().enumerate() {
            while ends.last() == Some(&pc) {
                let depth = ends.len();
                for (_, at) in names.values_mut() {
                    if *at == depth {
                        *at = usize::MAX;
                    }
                }
                ends.pop();
            }
            while program
                .locations
                .get(loc + 1)
                .is_some_and(|&(start, _)| start <= pc)
            {
                loc += 1;
            }
            let err = |issue| Error::Check {
                line: program.locations[loc].1,
                issue,
            };
            let take = |s: &mut Vec<Kind>| s.pop().ok_or(Error::Type);
            match op {
                Op::Push(v) => stack.push(v.kind()),
                Op::AssertKind(expected) => {
                    expect(*expected, *stack.last().ok_or(Error::Type)?).map_err(err)?
                }
                Op::Load(k) => {
                    let (kind, at) = names
                        .get(k.as_str())
                        .ok_or_else(|| err(TypeIssue::Unbound))?;
                    if *at > ends.len() {
                        return Err(err(TypeIssue::Unbound));
                    }
                    stack.push(*kind);
                }
                Op::Store(k) | Op::Next(k, _) => {
                    if self.tools.contains(k) || super::BUILTINS.contains(&k.as_str()) {
                        return Err(err(TypeIssue::ReservedName));
                    }
                    let kind = if let Op::Next(_, end) = op {
                        ends.push(*end);
                        Int
                    } else {
                        take(&mut stack)?
                    };
                    let (prior, at) = names.entry(k.as_str()).or_insert((kind, ends.len()));
                    expect(*prior, kind).map_err(err)?;
                    *at = (*at).min(ends.len());
                    if names.len() > MAX_NAMES {
                        return Err(err(TypeIssue::TooManyNames));
                    }
                }
                Op::Branch(end) => {
                    expect(Bool, take(&mut stack)?).map_err(err)?;
                    ends.push(*end);
                }
                Op::Discard => {
                    take(&mut stack)?;
                }
                Op::Binary(symbol) => {
                    expect(Int, take(&mut stack)?).map_err(err)?;
                    expect(Int, take(&mut stack)?).map_err(err)?;
                    stack.push(if matches!(symbol.as_str(), "+" | "-" | "*" | "//" | "%") {
                        Int
                    } else {
                        Bool
                    });
                }
                Op::Negate => {
                    expect(Int, take(&mut stack)?).map_err(err)?;
                    stack.push(Int);
                }
                Op::Index => {
                    expect(Int, take(&mut stack)?).map_err(err)?;
                    expect(List, take(&mut stack)?).map_err(err)?;
                    stack.push(Int);
                }
                Op::Iter => expect(List, take(&mut stack)?).map_err(err)?,
                Op::List(n) => {
                    for _ in 0..*n {
                        expect(Int, take(&mut stack)?).map_err(err)?;
                    }
                    stack.push(List);
                }
                Op::Call(k, n, _) => {
                    let base = stack.len().checked_sub(*n).ok_or(Error::Type)?;
                    let result = call(k, &stack[base..], self.contracts.as_ref()).map_err(err)?;
                    stack.truncate(base);
                    stack.push(result);
                }
                Op::Jump(_) => {}
            }
        }
        Ok(stack.pop().unwrap_or(Kind::None))
    }
}
