//! Policies de autorização. Toda action declara uma (ADR-0003); não existe
//! "sem policy".

use serde::Deserialize;

use crate::Session;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum Policy {
    /// Qualquer visitante.
    Public,
    /// Exige sessão.
    Authenticated,
    /// Exige sessão com pelo menos um dos papéis.
    Roles { roles: Vec<String> },
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum Denied {
    #[error("é preciso entrar")]
    Unauthenticated,
    #[error("sem permissão")]
    Forbidden,
}

impl Policy {
    pub fn check(&self, session: Option<&Session>) -> Result<(), Denied> {
        match self {
            Policy::Public => Ok(()),
            Policy::Authenticated => session.map(|_| ()).ok_or(Denied::Unauthenticated),
            Policy::Roles { roles } => {
                let session = session.ok_or(Denied::Unauthenticated)?;
                if session.roles().any(|role| roles.iter().any(|r| r == role)) {
                    Ok(())
                } else {
                    Err(Denied::Forbidden)
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(roles: &[&str]) -> Session {
        let mut data = serde_json::Map::new();
        data.insert("roles".into(), serde_json::json!(roles));
        Session {
            user: "ana".into(),
            data,
            expires_at: i64::MAX,
            ..Default::default()
        }
    }

    #[test]
    fn evaluates_policies() {
        let admin = Policy::Roles {
            roles: vec!["admin".into()],
        };
        assert_eq!(Policy::Public.check(None), Ok(()));
        assert_eq!(
            Policy::Authenticated.check(None),
            Err(Denied::Unauthenticated)
        );
        assert_eq!(Policy::Authenticated.check(Some(&session(&[]))), Ok(()));
        assert_eq!(admin.check(None), Err(Denied::Unauthenticated));
        assert_eq!(
            admin.check(Some(&session(&["leitor"]))),
            Err(Denied::Forbidden)
        );
        assert_eq!(admin.check(Some(&session(&["leitor", "admin"]))), Ok(()));
    }

    #[test]
    fn deserializes_from_js_manifest() {
        let p: Policy = serde_json::from_str(r#"{"type":"roles","roles":["admin"]}"#).unwrap();
        assert_eq!(
            p,
            Policy::Roles {
                roles: vec!["admin".into()]
            }
        );
        assert!(serde_json::from_str::<Policy>(r#"{"type":"qualquer"}"#).is_err());
    }
}
