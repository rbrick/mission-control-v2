//! Hold-to-move relay. The app resends a move about every 400 ms while a direction button is
//! held. This forwards those heartbeats to the driver and stops the mount on release, or by
//! itself when the heartbeats stop (app closed, network gone, phone locked).

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::time::Instant;

use tokio::sync::Mutex;

use crate::drivers::{DriverError, ObservatoryDriver};
use crate::types::MoveDirection;

/// How long the node waits for the next heartbeat before stopping the mount.
pub const HEARTBEAT_TIMEOUT: Duration = Duration::from_millis(1200);
/// How often a held move is re-sent to the driver. NINA's plugin stops by itself after 1.8 s
/// without a message, so this must stay well under that.
pub const KEEPALIVE: Duration = Duration::from_millis(800);
const WATCH_TICK: Duration = Duration::from_millis(200);
const STOP_ATTEMPTS: u32 = 3;

struct ActiveMove {
    direction: MoveDirection,
    driver: Arc<dyn ObservatoryDriver>,
    last_heartbeat: Instant,
    last_forward: Instant,
    generation: u64,
}

/// One hand move at a time per rig. The lock is held across driver calls on purpose, so a
/// release or a watchdog stop can never interleave with a start.
#[derive(Clone, Default)]
pub struct HandMoves {
    active: Arc<Mutex<HashMap<String, ActiveMove>>>,
    generations: Arc<AtomicU64>,
}

impl HandMoves {
    /// Starts or keeps going a move. `start` runs only when a new move begins: it connects to
    /// the rig and checks it is safe to move. Later heartbeats reuse that driver, so drivers
    /// that hold a connection for the move (NINA's socket) keep it.
    pub async fn hold<F, Fut>(
        &self,
        rig: &str,
        direction: MoveDirection,
        start: F,
    ) -> Result<(), DriverError>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Arc<dyn ObservatoryDriver>, DriverError>>,
    {
        let mut moves = self.active.lock().await;
        let now = Instant::now();
        if let Some(active) = moves.get_mut(rig) {
            if active.direction == direction {
                active.last_heartbeat = now;
                if now.duration_since(active.last_forward) < KEEPALIVE {
                    return Ok(());
                }
                active.last_forward = now;
                let driver = Arc::clone(&active.driver);
                if let Err(err) = driver.move_axis(direction, true).await {
                    moves.remove(rig);
                    stop_with_retries(driver.as_ref(), direction).await;
                    return Err(err);
                }
                return Ok(());
            }
            // A new direction: the old axis stops before the new one starts.
            if let Some(old) = moves.remove(rig) {
                old.driver.move_axis(old.direction, false).await?;
            }
        }

        let driver = start().await?;
        if let Err(err) = driver.move_axis(direction, true).await {
            stop_with_retries(driver.as_ref(), direction).await;
            return Err(err);
        }
        let generation = self.generations.fetch_add(1, Ordering::Relaxed);
        moves.insert(
            rig.to_string(),
            ActiveMove {
                direction,
                driver,
                last_heartbeat: now,
                last_forward: now,
                generation,
            },
        );
        drop(moves);
        self.watch(rig.to_string(), generation);
        Ok(())
    }

    /// Stops the rig's hand move, if one is going.
    pub async fn release(&self, rig: &str) -> Result<(), DriverError> {
        let mut moves = self.active.lock().await;
        match moves.remove(rig) {
            Some(active) => active.driver.move_axis(active.direction, false).await,
            None => Ok(()),
        }
    }

    pub async fn stop_all(&self) {
        let mut moves = self.active.lock().await;
        for (_, active) in moves.drain() {
            stop_with_retries(active.driver.as_ref(), active.direction).await;
        }
    }

    fn watch(&self, rig: String, generation: u64) {
        let active = Arc::clone(&self.active);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(WATCH_TICK).await;
                let mut moves = active.lock().await;
                let Some(current) = moves.get(&rig) else { return };
                if current.generation != generation {
                    return;
                }
                if current.last_heartbeat.elapsed() < HEARTBEAT_TIMEOUT {
                    continue;
                }
                if let Some(stale) = moves.remove(&rig) {
                    stop_with_retries(stale.driver.as_ref(), stale.direction).await;
                }
                return;
            }
        });
    }
}

async fn stop_with_retries(driver: &dyn ObservatoryDriver, direction: MoveDirection) {
    for attempt in 1..=STOP_ATTEMPTS {
        match driver.move_axis(direction, false).await {
            Ok(()) => return,
            Err(err) => {
                eprintln!(
                    "Hand move: stopping the {} move failed (attempt {attempt} of {STOP_ATTEMPTS}): {err}",
                    direction.as_str()
                );
                if attempt < STOP_ATTEMPTS {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drivers::{DriverStatus, MountAction, SequenceRunAction};
    use crate::session::SessionOutline;
    use crate::types::{
        ObservatoryCapabilities, ObservatoryEquipmentCommand, ObservatoryGuiding,
        ObservatorySequence, RigSessionConfig,
    };
    use async_trait::async_trait;
    use std::sync::Mutex as StdMutex;

    #[derive(Default)]
    struct Recorder {
        calls: StdMutex<Vec<(MoveDirection, bool)>>,
    }

    impl Recorder {
        fn calls(&self) -> Vec<(MoveDirection, bool)> {
            self.calls.lock().unwrap().clone()
        }
    }

    #[async_trait]
    impl ObservatoryDriver for Recorder {
        fn name(&self) -> &'static str {
            "recorder"
        }
        fn capabilities(&self) -> ObservatoryCapabilities {
            unimplemented!()
        }
        async fn ping(&self) -> Result<(), DriverError> {
            Ok(())
        }
        async fn status(&self) -> Result<DriverStatus, DriverError> {
            unimplemented!()
        }
        async fn mount(&self, _: MountAction) -> Result<String, DriverError> {
            unimplemented!()
        }
        async fn equipment(&self, _: ObservatoryEquipmentCommand) -> Result<String, DriverError> {
            unimplemented!()
        }
        async fn move_axis(&self, direction: MoveDirection, moving: bool) -> Result<(), DriverError> {
            self.calls.lock().unwrap().push((direction, moving));
            Ok(())
        }
        async fn read_sequence(&self) -> Result<serde_json::Value, DriverError> {
            unimplemented!()
        }
        async fn load_sequence(
            &self,
            _: &ObservatorySequence,
            _: &RigSessionConfig,
        ) -> Result<SessionOutline, DriverError> {
            unimplemented!()
        }
        async fn run_sequence(&self, _: SequenceRunAction) -> Result<(), DriverError> {
            unimplemented!()
        }
        async fn guiding(&self) -> Result<Option<ObservatoryGuiding>, DriverError> {
            unimplemented!()
        }
        async fn image(&self, _: usize) -> Result<Vec<u8>, DriverError> {
            unimplemented!()
        }
    }

    fn starter(
        driver: &Arc<Recorder>,
    ) -> impl FnOnce() -> std::future::Ready<Result<Arc<dyn ObservatoryDriver>, DriverError>> {
        let driver: Arc<dyn ObservatoryDriver> = driver.clone();
        move || std::future::ready(Ok(driver))
    }

    #[tokio::test(start_paused = true)]
    async fn stops_when_heartbeats_stop() {
        let moves = HandMoves::default();
        let driver = Arc::new(Recorder::default());
        moves.hold("rig", MoveDirection::North, starter(&driver)).await.unwrap();
        tokio::time::sleep(Duration::from_millis(400)).await;
        moves.hold("rig", MoveDirection::North, starter(&driver)).await.unwrap();
        assert_eq!(driver.calls(), vec![(MoveDirection::North, true)]);

        tokio::time::sleep(HEARTBEAT_TIMEOUT + WATCH_TICK * 2).await;
        assert_eq!(
            driver.calls(),
            vec![(MoveDirection::North, true), (MoveDirection::North, false)]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn keeps_alive_and_switches_direction() {
        let moves = HandMoves::default();
        let driver = Arc::new(Recorder::default());
        moves.hold("rig", MoveDirection::East, starter(&driver)).await.unwrap();
        tokio::time::sleep(KEEPALIVE).await;
        moves.hold("rig", MoveDirection::East, starter(&driver)).await.unwrap();
        moves.hold("rig", MoveDirection::South, starter(&driver)).await.unwrap();
        moves.release("rig").await.unwrap();
        assert_eq!(
            driver.calls(),
            vec![
                (MoveDirection::East, true),
                (MoveDirection::East, true),
                (MoveDirection::East, false),
                (MoveDirection::South, true),
                (MoveDirection::South, false),
            ]
        );
        tokio::time::sleep(HEARTBEAT_TIMEOUT * 2).await;
        assert_eq!(driver.calls().len(), 5, "release leaves nothing for the watchdog");
    }
}
