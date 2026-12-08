pub mod agents;
pub mod astronomy;
pub mod camera;
pub mod config;
pub mod discovery;
pub mod drivers;
pub mod mcp;
pub mod server;
pub mod service;
pub mod types;
pub mod update;

include!(concat!(env!("OUT_DIR"), "/embedded_web.rs"));
