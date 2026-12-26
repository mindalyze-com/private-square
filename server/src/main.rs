use time::macros::format_description;
use tracing_subscriber::filter::{FilterExt, LevelFilter, Targets, filter_fn};
use tracing_subscriber::fmt::time::UtcTime;
use tracing_subscriber::prelude::*;

fn init_logging() -> Result<(), String> {
    let level = std::env::var("PS_LOG_LEVEL").ok().filter(|level| !level.is_empty());
    let level = level
        .as_deref()
        .unwrap_or("info")
        .parse::<LevelFilter>()
        .map_err(|_| "Invalid PS_LOG_LEVEL. Use off, error, warn, info, debug, or trace.")?;
    let directives = std::env::var("RUST_LOG").unwrap_or_default();
    let mut targets = if directives.trim().is_empty() {
        Targets::new()
    } else {
        directives
            .parse::<Targets>()
            .map_err(|_| "Invalid RUST_LOG. Use a level or directives like private_square::http=debug.")?
    };
    if targets.default_level().is_none() {
        targets = targets.with_default(level);
    }
    let app_only = filter_fn(|metadata| metadata.target().starts_with("private_square"));
    let timer =
        UtcTime::new(format_description!("[year]-[month]-[day] [hour]:[minute]:[second].[subsecond digits:3]Z"));
    tracing_subscriber::registry()
        .with(tracing_subscriber::fmt::layer().with_timer(timer).with_ansi(false).with_filter(targets.and(app_only)))
        .init();
    Ok(())
}

fn main() {
    if let Err(message) = init_logging() {
        eprintln!("{message}");
        std::process::exit(1);
    }
    if let Err(message) = private_square::server::main() {
        tracing::error!("{message}");
        std::process::exit(1);
    }
}
