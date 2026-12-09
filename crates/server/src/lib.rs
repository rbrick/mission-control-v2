pub mod agents;
pub mod config;
pub mod fleet;
pub mod host;
pub mod mcp;
pub mod proxy;
pub mod server;

include!(concat!(env!("OUT_DIR"), "/embedded_web.rs"));
