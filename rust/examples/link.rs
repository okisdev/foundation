//! Two programs that talk over a link. The other one can be written in any language that follows the standard.
//!
//! `link ask <program> <argument>…` starts a program, asks it something, and hears what it tells. `link answer` is such a program.

use std::{
    io::{Write, stderr},
    process::exit,
    time::Duration,
};

use foundation::{
    Failure, Link, Program,
    link::{self, Peer, Side, Terms},
};
use serde_json::{Value, json};
use tokio::sync::mpsc;

const WITHIN: Duration = Duration::from_secs(20);
const LIMIT: usize = 1024 * 1024;

fn terms() -> Terms {
    Terms {
        versions: vec![1, 2],
        within: WITHIN,
        quiet: Duration::from_secs(20),
    }
}

struct Answering;

impl Side for Answering {
    async fn catch_up(&self, _: &Peer) -> Result<(), Failure> {
        Ok(())
    }

    async fn hear(&self, _: Value) -> Result<(), Failure> {
        Ok(())
    }

    async fn answer(&self, question: Value) -> Result<Value, Failure> {
        match question.as_str() {
            Some("die") => {
                // The last words of a helper are for the program that started it, and are the reason of its failure.
                let _ = writeln!(stderr(), "no memory left");
                exit(3);
            }
            Some("secret") => Err(Failure::denied("only the owner may ask this")),
            _ => Ok(json!({ "heard": question })),
        }
    }
}

struct Hearing(mpsc::Sender<Value>);

impl Side for Hearing {
    async fn catch_up(&self, _: &Peer) -> Result<(), Failure> {
        Ok(())
    }

    async fn hear(&self, news: Value) -> Result<(), Failure> {
        // Nobody waits for more than the first one.
        let _ = self.0.try_send(news);
        Ok(())
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Failure> {
    let mut arguments = std::env::args().skip(1);
    match (arguments.next().as_deref(), arguments.next()) {
        (Some("answer"), None) => {
            let link = Link::open("the parent", link::own(LIMIT)?, terms(), Answering);
            link.tell("ready", WITHIN).await?;
            // That the parent is gone is how this ends.
            let _ = link.ended().await;
        }
        (Some("ask"), Some(program)) => {
            let (heard, mut news) = mpsc::channel(1);
            let wire = Program::new(&program).args(arguments).talk(LIMIT)?;
            let link = Link::open(program, wire, terms(), Hearing(heard));
            let answer: Value = link.ask("é🙂漢", WITHIN).await?;
            let told = news.recv().await;
            println!("{answer} {}", told.unwrap_or_default());
            link.close().await;
        }
        _ => return Err(Failure::refused("say `ask` and a program, or `answer`")),
    }
    Ok(())
}
