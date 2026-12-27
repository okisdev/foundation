use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};

/// What an app wants to tell a person, without the sentence: a name that never changes its meaning, and the values that belong into the sentence. It comes from one of the [`codes!`](crate::codes) of the app.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "Arrived", into = "Parts")]
pub struct Code(Box<Parts>);

/// In a box, because every result that can fail has room for it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
struct Parts {
    #[serde(rename = "code")]
    name: String,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    with: BTreeMap<String, CodeValue>,
}

/// A value that belongs into a sentence.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CodeValue {
    /// A text.
    Text(String),
    /// A number.
    Number(Number),
}

/// A code as another program wrote it, which can have a newer version.
#[derive(Deserialize)]
struct Arrived {
    code: String,
    with: Option<Value>,
}

impl From<Code> for Parts {
    fn from(code: Code) -> Self {
        *code.0
    }
}

impl From<Arrived> for Code {
    fn from(Arrived { code, with }: Arrived) -> Self {
        Self::arrived(code, with)
    }
}

impl Code {
    /// Leaves out every value that is neither a text nor a number.
    pub(crate) fn arrived(name: String, with: Option<Value>) -> Self {
        let Some(Value::Object(with)) = with else {
            return Self::new(name);
        };
        let with = with.into_iter().filter_map(|(name, value)| {
            let value = CodeValue::deserialize(value).ok()?;
            Some((name, value))
        });
        Self(Box::new(Parts {
            name,
            with: with.collect(),
        }))
    }

    #[doc(hidden)]
    pub fn new(name: impl Into<String>) -> Self {
        Self(Box::new(Parts {
            name: name.into(),
            with: BTreeMap::new(),
        }))
    }

    #[doc(hidden)]
    pub fn with(mut self, name: &str, value: &impl InCode) -> Self {
        self.0.with.insert(name.to_owned(), value.write());
        self
    }

    /// Its name, such as `folder_exists`.
    pub fn name(&self) -> &str {
        &self.0.name
    }

    /// One of its values.
    pub fn value(&self, name: &str) -> Option<&CodeValue> {
        self.0.with.get(name)
    }

    /// The code of the app that it is, or nothing when the app does not know it, or when a value is missing or is something else than declared.
    pub fn read<C: Codes>(&self) -> Option<C> {
        C::read(self)
    }
}

/// The codes of an app. [`codes!`](crate::codes) declares them.
pub trait Codes: Sized {
    /// As other programs read it.
    fn code(&self) -> Code;

    /// See [`Code::read`].
    fn read(code: &Code) -> Option<Self>;
}

/// What the value of a code can be: a `String` or a whole number.
pub trait InCode: Sized {
    /// As other programs read it.
    fn write(&self) -> CodeValue;

    /// Nothing when it is something else.
    fn read(value: &CodeValue) -> Option<Self>;
}

impl InCode for String {
    fn write(&self) -> CodeValue {
        CodeValue::Text(self.clone())
    }

    fn read(value: &CodeValue) -> Option<Self> {
        match value {
            CodeValue::Text(text) => Some(text.clone()),
            CodeValue::Number(_) => None,
        }
    }
}

impl From<String> for CodeValue {
    fn from(text: String) -> Self {
        Self::Text(text)
    }
}

impl From<&str> for CodeValue {
    fn from(text: &str) -> Self {
        Self::Text(text.to_owned())
    }
}

macro_rules! whole_numbers {
    ($($number:ty),+) => {$(
        impl From<$number> for CodeValue {
            fn from(number: $number) -> Self {
                Self::Number(number.into())
            }
        }

        impl InCode for $number {
            fn write(&self) -> CodeValue {
                (*self).into()
            }

            fn read(value: &CodeValue) -> Option<Self> {
                let CodeValue::Number(number) = value else {
                    return None;
                };
                let unsigned = || number.as_u64()?.try_into().ok();
                let signed = || number.as_i64()?.try_into().ok();
                unsigned().or_else(signed)
            }
        }
    )+};
}

whole_numbers!(u8, u16, u32, u64, usize, i8, i16, i32, i64, isize);

/// Declares everything that an app wants to tell a person, in one place. A code that has no name, or a value that is neither a `String` nor a whole number, does not compile.
///
/// ```
/// use foundation::{Failure, Meaning, codes};
///
/// codes! {
///     /// What this app tells a person.
///     #[derive(Debug, PartialEq)]
///     pub enum Problem {
///         /// There is a folder of that name.
///         FolderExists { name: String } = "folder_exists",
///         /// Nobody is signed in.
///         SignedOut = "signed_out",
///     }
/// }
///
/// let failure = Failure::refused("music is there already")
///     .coded(Problem::FolderExists { name: "music".into() });
/// let words = match failure.meaning() {
///     Meaning::Code(Problem::FolderExists { name }) => format!("There is a folder {name}."),
///     Meaning::Code(Problem::SignedOut) | Meaning::Denied => "Sign in first.".into(),
///     Meaning::Busy => "Wait a moment.".into(),
///     Meaning::Timeout | Meaning::Unavailable => "Try again later.".into(),
///     Meaning::Refused | Meaning::TooLarge => "That is not possible.".into(),
///     Meaning::Broken | Meaning::Cancelled => "That did not work.".into(),
/// };
/// assert_eq!(words, "There is a folder music.");
/// ```
///
/// ```compile_fail
/// foundation::codes! { enum Problem { TooOld { versions: Vec<u32> } = "too_old" } }
/// ```
#[macro_export]
macro_rules! codes {
    (
        $(#[$of_enum:meta])*
        $sight:vis enum $name:ident {
            $(
                $(#[$of_code:meta])*
                $variant:ident $({ $($(#[$of_value:meta])* $value:ident: $type:ty),+ $(,)? })? = $code:literal
            ),+ $(,)?
        }
    ) => {
        $(#[$of_enum])*
        $sight enum $name {
            $($(#[$of_code])* $variant $({ $($(#[$of_value])* $value: $type),+ })?),+
        }

        impl $crate::Codes for $name {
            fn code(&self) -> $crate::Code {
                match self {
                    $(Self::$variant $({ $($value),+ })? =>
                        $crate::Code::new($code)$($(.with(stringify!($value), $value))+)?),+
                }
            }

            fn read(code: &$crate::Code) -> Option<Self> {
                match code.name() {
                    $($code => Some(Self::$variant $({
                        $($value: $crate::InCode::read(code.value(stringify!($value))?)?),+
                    })?),)+
                    _ => None,
                }
            }
        }
    };
}
