//! Request failures. A [`Failure`] becomes an HTTP status with a short plain-text message
//! that the browser client shows or matches; an [`Error::Abort`] closes the connection
//! without a response, as for a client that stopped sending its request.

use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Failure {
    pub status: u16,
    pub message: &'static str,
    pub code: Option<&'static str>,
    pub retry_after: Option<u32>,
}

impl Failure {
    pub const fn new(status: u16, message: &'static str) -> Self {
        Self { status, message, code: None, retry_after: None }
    }

    pub const fn coded(status: u16, message: &'static str, code: &'static str) -> Self {
        Self { status, message, code: Some(code), retry_after: None }
    }

    pub fn retry_after(self, seconds: u32) -> Self {
        Self { retry_after: Some(seconds), ..self }
    }

    pub fn check(self, condition: bool) -> Result<()> {
        if condition { Ok(()) } else { Err(self) }
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} {}", self.status, self.message)
    }
}

impl std::error::Error for Failure {}

pub type Result<T, E = Failure> = std::result::Result<T, E>;

pub fn require(ok: bool, status: u16, message: &'static str) -> Result<()> {
    if ok { Ok(()) } else { Err(Failure::new(status, message)) }
}

#[derive(Debug)]
pub enum Error {
    Fail(Failure),
    /// The request could not be read in full or in time. The connection is dropped.
    Abort(&'static str),
}

impl From<Failure> for Error {
    fn from(failure: Failure) -> Self {
        Error::Fail(failure)
    }
}
