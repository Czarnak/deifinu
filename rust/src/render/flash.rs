//! Unified's three half-cycle durations share a common clock. A screen,
//! its windows and its faceplates all see the same instant.
use super::*;
use std::time::Duration;

#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub struct FlashPhases {
    // At 500 ms per tick, bits 0, 1 and 2 give fast, medium and slow.
    tick: u8,
    fixed: bool,
}

impl FlashPhases {
    pub fn at(elapsed: Duration) -> Self {
        Self {
            tick: ((elapsed.as_millis() / 500) % 8) as u8,
            fixed: false,
        }
    }

    /// The public static rasterizer can also request either state
    /// explicitly, independent of the captured rate.
    pub(super) fn still(alternate: bool) -> Self {
        Self {
            tick: if alternate { 7 } else { 0 },
            fixed: true,
        }
    }

    pub fn fast(self) -> bool {
        self.tick & 1 != 0
    }
}

#[derive(Default, Debug)]
pub(super) struct Frame {
    pub phases: FlashPhases,
    pub rates: u8,
}

impl Frame {
    pub fn new(phases: FlashPhases) -> Self {
        Self { phases, rates: 0 }
    }

    /// Track only evaluated, supported patterns. A static converter row
    /// preceding a flashing row must not wake the desktop on every tick.
    pub fn select<'a>(
        &mut self,
        rate: &Value,
        first: &'a Value,
        second: &'a Value,
    ) -> Option<&'a Value> {
        if self.phases.fixed {
            let value = if self.phases.fast() { second } else { first };
            return (!value.is_null()).then_some(value);
        }
        if first.is_null() || second.is_null() {
            return None;
        }
        let rate = rate.as_str()?;
        let bit = if rate.eq_ignore_ascii_case("fast") {
            1
        } else if rate.eq_ignore_ascii_case("medium") {
            2
        } else if rate.eq_ignore_ascii_case("slow") {
            4
        } else {
            return None;
        };
        self.rates |= bit;
        Some(if self.phases.tick & bit == 0 {
            first
        } else {
            second
        })
    }
}

impl Scene {
    pub fn flash_changed(&self, before: FlashPhases, after: FlashPhases) -> bool {
        (before.tick ^ after.tick) & self.flash_rates != 0
    }

    /// Schedule the next boundary of the fastest active binding. A frame
    /// delivered late uses elapsed time, so slower phases cannot drift.
    pub fn next_flash(&self, elapsed: Duration) -> Option<Duration> {
        if self.flash_rates == 0 {
            return None;
        }
        let period = 500_u64 << self.flash_rates.trailing_zeros();
        let remainder = (elapsed.as_millis() % period as u128) as u64;
        Some(Duration::from_millis(period - remainder))
    }
}
