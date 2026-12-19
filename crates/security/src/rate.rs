//! Rate limit por IP e por action (GCRA, via `governor`).

use std::collections::HashMap;
use std::hash::Hash;
use std::net::IpAddr;
use std::num::NonZeroU32;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use governor::{DefaultKeyedRateLimiter, Quota as GQuota};
use serde::Deserialize;

/// `max` requisições a cada `per_seconds`, por IP.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Quota {
    pub max: u32,
    pub per_seconds: u32,
}

impl Default for Quota {
    fn default() -> Self {
        Self {
            max: 60,
            per_seconds: 60,
        }
    }
}

type IpLimiter = Arc<DefaultKeyedRateLimiter<IpAddr>>;

#[derive(Default)]
pub struct RateLimiter {
    limiters: Mutex<HashMap<(String, Quota), IpLimiter>>,
}

impl RateLimiter {
    /// `true` se a requisição pode seguir.
    pub fn check(&self, action: &str, quota: Quota, ip: IpAddr) -> bool {
        let (Some(max), Some(per)) = (
            NonZeroU32::new(quota.max),
            NonZeroU32::new(quota.per_seconds),
        ) else {
            return false;
        };
        let limiter = {
            let mut limiters = self.limiters.lock().unwrap_or_else(|e| e.into_inner());
            Arc::clone(
                limiters
                    .entry((action.to_owned(), quota))
                    .or_insert_with(|| {
                        let period = Duration::from_secs(u64::from(per.get())) / max.get();
                        let gquota = GQuota::with_period(period.max(Duration::from_nanos(1)))
                            .expect("período positivo")
                            .allow_burst(max);
                        Arc::new(DefaultKeyedRateLimiter::keyed(gquota))
                    }),
            )
        };
        let allowed = limiter.check_key(&ip).is_ok();
        // Evita crescer sem limite com IPs que não voltam.
        if limiter.len() > 100_000 {
            limiter.retain_recent();
        }
        allowed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_per_ip_and_action() {
        let limiter = RateLimiter::default();
        let quota = Quota {
            max: 3,
            per_seconds: 60,
        };
        let a: IpAddr = "10.0.0.1".parse().unwrap();
        let b: IpAddr = "10.0.0.2".parse().unwrap();
        assert!((0..3).all(|_| limiter.check("criar", quota, a)));
        assert!(!limiter.check("criar", quota, a), "4ª do mesmo IP");
        assert!(limiter.check("criar", quota, b), "outro IP");
        assert!(limiter.check("outra", quota, a), "outra action");
        assert!(!limiter.check(
            "x",
            Quota {
                max: 0,
                per_seconds: 1
            },
            a
        ));
    }
}
