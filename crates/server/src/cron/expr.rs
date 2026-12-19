//! Expressões cron: 5 campos (`min hora dia mês dia-da-semana`) ou 6, com os
//! segundos na frente. Em UTC.
//!
//! Aceita `*`, `?`, números, intervalos (`1-5`), passos (`*/15`, `10-40/10`,
//! `5/10`), listas (`1,15,30`), nomes (`jan`–`dec`, `sun`–`sat`; domingo é 0
//! ou 7) e os atalhos `@yearly`, `@monthly`, `@weekly`, `@daily`, `@hourly`.
//! Como no cron do Vixie: com dia do mês **e** dia da semana restritos, vale
//! qualquer um dos dois.

/// Uma expressão já compilada em conjuntos de bits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Schedule {
    seconds: u64,
    minutes: u64,
    hours: u32,
    days: u32,
    months: u16,
    weekdays: u8,
    /// `*` (ou `?`) no dia do mês / no dia da semana.
    any_day: bool,
    any_weekday: bool,
}

const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];
const WEEKDAYS: [&str; 7] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/// Até onde procurar o próximo horário (ex.: `0 0 30 2 *` nunca acontece).
const SEARCH_YEARS: i64 = 8;

fn field(
    text: &str,
    min: u32,
    max: u32,
    names: &[&str],
    what: &str,
) -> Result<(u64, bool), String> {
    let value = |part: &str| -> Result<u32, String> {
        let lower = part.to_ascii_lowercase();
        if let Some(index) = names.iter().position(|name| *name == lower) {
            return Ok(index as u32 + min);
        }
        part.parse::<u32>()
            .map_err(|_| format!("{what}: valor inválido {part:?}"))
    };
    let mut bits = 0u64;
    let any = text == "*" || text == "?";
    for item in text.split(',') {
        if item.is_empty() {
            return Err(format!("{what}: item vazio"));
        }
        let (range, step) = match item.split_once('/') {
            Some((range, step)) => {
                let step: u32 = step
                    .parse()
                    .map_err(|_| format!("{what}: passo inválido {step:?}"))?;
                if step == 0 {
                    return Err(format!("{what}: passo zero"));
                }
                (range, step)
            }
            None => (item, 1),
        };
        let (start, end) = if range == "*" || range == "?" {
            (min, max)
        } else if let Some((a, b)) = range.split_once('-') {
            (value(a)?, value(b)?)
        } else {
            let start = value(range)?;
            // `5/10`: de 5 até o fim, de 10 em 10.
            (start, if step > 1 { max } else { start })
        };
        if start < min || end > max || start > end {
            return Err(format!("{what}: fora de {min}-{max} ({item:?})"));
        }
        let mut n = start;
        while n <= end {
            bits |= 1 << n;
            n += step;
        }
    }
    Ok((bits, any))
}

impl Schedule {
    pub(crate) fn parse(expression: &str) -> Result<Self, String> {
        let expression = expression.trim();
        let expanded = match expression {
            "@yearly" | "@annually" => "0 0 1 1 *",
            "@monthly" => "0 0 1 * *",
            "@weekly" => "0 0 * * 0",
            "@daily" | "@midnight" => "0 0 * * *",
            "@hourly" => "0 * * * *",
            other if other.starts_with('@') => {
                return Err(format!("atalho desconhecido {other:?}"));
            }
            other => other,
        };
        let parts: Vec<&str> = expanded.split_whitespace().collect();
        let (seconds, rest) = match parts.len() {
            5 => ("0", &parts[..]),
            6 => (parts[0], &parts[1..]),
            n => return Err(format!("esperava 5 ou 6 campos, veio {n}")),
        };
        let (seconds, _) = field(seconds, 0, 59, &[], "segundos")?;
        let (minutes, _) = field(rest[0], 0, 59, &[], "minutos")?;
        let (hours, _) = field(rest[1], 0, 23, &[], "horas")?;
        let (days, any_day) = field(rest[2], 1, 31, &[], "dia do mês")?;
        let (months, _) = field(rest[3], 1, 12, &MONTHS, "mês")?;
        let (weekdays, any_weekday) = field(rest[4], 0, 7, &WEEKDAYS, "dia da semana")?;
        // 7 também é domingo.
        let weekdays = (weekdays | (weekdays >> 7)) & 0x7f;
        Ok(Self {
            seconds,
            minutes,
            hours: hours as u32,
            days: days as u32,
            months: months as u16,
            weekdays: weekdays as u8,
            any_day,
            any_weekday,
        })
    }

    fn day_matches(&self, day: u32, weekday: u32) -> bool {
        let by_day = self.days & (1 << day) != 0;
        let by_weekday = self.weekdays & (1 << weekday) != 0;
        match (self.any_day, self.any_weekday) {
            (true, true) => true,
            (false, true) => by_day,
            (true, false) => by_weekday,
            (false, false) => by_day || by_weekday,
        }
    }

    /// O primeiro instante (segundos Unix, UTC) depois de `after` que casa.
    pub(crate) fn next_after(&self, after: i64) -> Option<i64> {
        let limit = after + SEARCH_YEARS * 366 * 86_400;
        let mut t = after + 1;
        while t <= limit {
            let days = t.div_euclid(86_400);
            let secs = t.rem_euclid(86_400);
            let (year, month, day) = civil_from_days(days);
            let (hour, minute, second) = (secs / 3600, secs / 60 % 60, secs % 60);
            if self.months & (1 << month) == 0 {
                let (y, m) = if month == 12 {
                    (year + 1, 1)
                } else {
                    (year, month + 1)
                };
                t = days_from_civil(y, m, 1) * 86_400;
                continue;
            }
            let weekday = (days + 4).rem_euclid(7) as u32;
            if !self.day_matches(day, weekday) {
                t = (days + 1) * 86_400;
                continue;
            }
            if self.hours & (1 << hour) == 0 {
                t = days * 86_400 + (hour + 1) * 3600;
                continue;
            }
            if self.minutes & (1 << minute) == 0 {
                t = days * 86_400 + hour * 3600 + (minute + 1) * 60;
                continue;
            }
            if self.seconds & (1 << second) == 0 {
                t += 1;
                continue;
            }
            return Some(t);
        }
        None
    }
}

/// Dias desde 1970-01-01 → (ano, mês 1–12, dia 1–31). Algoritmo de Howard
/// Hinnant (`civil_from_days`).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let yoe = year.rem_euclid(400);
    let month = i64::from(month);
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    /// `2026-11-21T10:07:30Z` etc. → segundos Unix.
    fn at(y: i64, mo: u32, d: u32, h: i64, mi: i64, s: i64) -> i64 {
        days_from_civil(y, mo, d) * 86_400 + h * 3600 + mi * 60 + s
    }

    fn next(expr: &str, from: i64) -> i64 {
        Schedule::parse(expr).unwrap().next_after(from).unwrap()
    }

    #[test]
    fn calendar_roundtrip() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(days_from_civil(2000, 2, 29), 11_016);
        assert_eq!(
            civil_from_days(days_from_civil(2026, 11, 21)),
            (2026, 11, 21)
        );
        // 2026-11-21 é sábado.
        assert_eq!((days_from_civil(2026, 11, 21) + 4).rem_euclid(7), 6);
    }

    #[test]
    fn common_expressions() {
        let now = at(2026, 11, 21, 10, 7, 30);
        assert_eq!(next("*/5 * * * *", now), at(2026, 11, 21, 10, 10, 0));
        assert_eq!(next("* * * * *", now), at(2026, 11, 21, 10, 8, 0));
        assert_eq!(next("0 * * * *", now), at(2026, 11, 21, 11, 0, 0));
        assert_eq!(next("@daily", now), at(2026, 11, 22, 0, 0, 0));
        assert_eq!(next("@monthly", now), at(2026, 12, 1, 0, 0, 0));
        assert_eq!(next("@yearly", now), at(2027, 1, 1, 0, 0, 0));
        // Segunda-feira às 9h (2026-11-23).
        assert_eq!(next("0 9 * * mon", now), at(2026, 11, 23, 9, 0, 0));
        assert_eq!(next("0 9 * * 1-5", now), at(2026, 11, 23, 9, 0, 0));
        // Domingo: 0 ou 7.
        assert_eq!(next("0 0 * * 7", now), at(2026, 11, 22, 0, 0, 0));
        assert_eq!(next("0 0 * * sun", now), at(2026, 11, 22, 0, 0, 0));
        // Seis campos: segundos.
        assert_eq!(next("*/10 * * * * *", now), at(2026, 11, 21, 10, 7, 40));
        assert_eq!(next("15 30 * * * *", now), at(2026, 11, 21, 10, 30, 15));
        // Listas, intervalos com passo e `n/passo`.
        assert_eq!(next("0 8,12,18 * * *", now), at(2026, 11, 21, 12, 0, 0));
        assert_eq!(next("10-40/10 * * * *", now), at(2026, 11, 21, 10, 10, 0));
        assert_eq!(next("5/20 * * * *", now), at(2026, 11, 21, 10, 25, 0));
        // Nomes de mês e virada de ano.
        assert_eq!(next("0 0 1 jan *", now), at(2027, 1, 1, 0, 0, 0));
        // 29 de fevereiro: o próximo bissexto.
        assert_eq!(next("0 0 29 2 *", now), at(2028, 2, 29, 0, 0, 0));
    }

    #[test]
    fn day_of_month_or_day_of_week() {
        let now = at(2026, 11, 21, 10, 0, 0);
        // Vixie: dia 25 OU sexta-feira (a próxima sexta é 27; o dia 25 vem antes).
        assert_eq!(next("0 0 25 * fri", now), at(2026, 11, 25, 0, 0, 0));
        assert_eq!(next("0 0 30 * mon", now), at(2026, 11, 23, 0, 0, 0));
    }

    #[test]
    fn rejects_bad_expressions() {
        for bad in [
            "",
            "* * * *",
            "* * * * * * *",
            "60 * * * *",
            "* 24 * * *",
            "* * 0 * *",
            "* * * 13 *",
            "* * * * 8",
            "*/0 * * * *",
            "5-1 * * * *",
            "a * * * *",
            "1,,2 * * * *",
            "@sempre",
        ] {
            assert!(Schedule::parse(bad).is_err(), "{bad:?}");
        }
        assert_eq!(Schedule::parse("0 0 30 2 *").unwrap().next_after(0), None);
    }

    proptest! {
        // O próximo horário casa a expressão e nada entre `from` e ele casa.
        #[test]
        fn next_is_the_first_match(
            minute in prop::sample::select(vec!["*", "*/7", "0", "15,45", "10-20"]),
            hour in prop::sample::select(vec!["*", "3", "*/6", "9-17"]),
            weekday in prop::sample::select(vec!["*", "1-5", "0", "sat"]),
            from in 0i64..4_000_000_000,
        ) {
            let schedule = Schedule::parse(&format!("{minute} {hour} * * {weekday}")).unwrap();
            let found = schedule.next_after(from).unwrap();
            prop_assert!(found > from);
            prop_assert!(found % 60 == 0);
            prop_assert_eq!(schedule.next_after(found - 1), Some(found));
            // Minuto a minuto: nenhum horário anterior casa (até 8 dias).
            let mut t = (from / 60 + 1) * 60;
            let mut checked = 0;
            while t < found && checked < 12_000 {
                prop_assert!(schedule.next_after(t - 1) != Some(t));
                t += 60;
                checked += 1;
            }
        }

        #[test]
        fn parse_never_panics(text in ".{0,60}") {
            let _ = Schedule::parse(&text);
        }
    }
}
