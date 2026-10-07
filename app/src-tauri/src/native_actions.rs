//! Native actions in a window on migrated graphs (ticket `01M44WRW8H`;
//! specification `01M44SZ5ZZ` §8 and §12).
//!
//! "Native terminals, dialogs, file opening and source-checkout actions
//! remain in Tauri/CLI and require an explicit local checkout association.
//! Without one, return a clear unavailable result while graph editing remains
//! available."
//!
//! The one native action a direct window starts on a graph's behalf is the
//! terminal's shell, so this is where that rule lives:
//!
//! - **A shell that is already running is the window's**, and graph
//!   navigation never moves, restarts or refuses it — the existing terminal
//!   behaviour, unchanged.
//! - **A new shell opens only in an explicitly associated checkout.** The page
//!   names the graph it is showing and the checkout it believes is associated
//!   with it; that claim is checked here, against this device's association
//!   records, through the CLI's own routing (`remote-graph bridge` `route`),
//!   before anything starts. The checkout must route to exactly that service
//!   and graph, and be a directory on this device.
//! - **Anything else is unavailable**, with the reason and the way forward.
//!   Nothing falls back to the user's home or the launch directory for a
//!   migrated graph, and nothing is ever asked of the service: a graph reply
//!   carries no path this module would act on, and the service has no shell
//!   to substitute.
//!
//! Tauri-free on purpose, like `remote_graph.rs`, so the rule is exercised
//! without a webview.

use serde_json::Value;

/// A native action this device cannot perform for that graph.
pub const ORK_NATIVE_UNAVAILABLE: &str = "ORK_NATIVE_UNAVAILABLE";

/// The page's answer when a native action cannot happen, and why.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct Unavailable {
    pub code: String,
    pub message: String,
}

fn unavailable(message: String) -> Unavailable {
    Unavailable {
        code: ORK_NATIVE_UNAVAILABLE.into(),
        message,
    }
}

/// The graph a direct window is showing, by identity only.
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectGraph {
    pub service_id: String,
    pub graph_id: String,
}

/// The way forward every refusal names.
const ASSOCIATE: &str = "associate one in Connections or with `ork remote associate`. \
     nothing was started on this device or on the service";

/// The bridge request that asks this device which graph a checkout addresses.
pub fn route_request(checkout: &str) -> Value {
    serde_json::json!({ "op": "route", "checkout": checkout })
}

/// Where a new shell for `graph` may open: `checkout`, once this device's own
/// routing confirms it is associated with exactly that service and graph and
/// it is a directory here — or the unavailable result saying why not.
///
/// `route` runs the bridge's `route` for a checkout (the chassis spawns the
/// CLI); `is_dir` is injected so the rule is pinned without a filesystem.
pub fn verified_checkout(
    graph: Option<&DirectGraph>,
    checkout: Option<&str>,
    route: impl FnOnce(&Value) -> Result<Value, Value>,
    is_dir: impl Fn(&str) -> bool,
) -> Result<String, Unavailable> {
    let Some(graph) = graph else {
        return Err(unavailable(format!(
            "the terminal opens in the local checkout of the graph on screen, and no graph is selected; {ASSOCIATE}"
        )));
    };
    let named = format!("graph {} (service {})", graph.graph_id, graph.service_id);
    let checkout = match checkout.map(str::trim).filter(|c| !c.is_empty()) {
        Some(checkout) => checkout,
        None => {
            return Err(unavailable(format!(
                "no local checkout is associated with {named} on this device, and the terminal opens only in one; {ASSOCIATE}"
            )))
        }
    };
    if !checkout.starts_with('/') || checkout.contains('\0') || checkout.starts_with("remote:") {
        return Err(unavailable(format!(
            "'{checkout}' is not a local checkout path, so no terminal opens for {named}; {ASSOCIATE}"
        )));
    }
    let answer = match route(&route_request(checkout)) {
        Ok(answer) => answer,
        Err(err) => {
            let why = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("the routing could not be read");
            return Err(unavailable(format!(
                "this device's association for {checkout} could not be checked ({why}); no terminal was started"
            )));
        }
    };
    let field = |name: &str| answer.get(name).and_then(Value::as_str).unwrap_or("");
    if field("kind") != "remote"
        || field("serviceId") != graph.service_id
        || field("graphId") != graph.graph_id
        || field("checkout") != checkout
    {
        return Err(unavailable(format!(
            "{checkout} is not this device's associated checkout for {named}, so no terminal opens there; {ASSOCIATE}"
        )));
    }
    if !is_dir(checkout) {
        return Err(unavailable(format!(
            "{checkout}, the checkout associated with {named}, is not a directory on this device; no terminal was started"
        )));
    }
    Ok(checkout.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SERVICE: &str = "svc_0123456789abcdef";
    const GRAPH: &str = "01M44WRW8H2J0K13FKP91F56ZB";

    fn graph() -> DirectGraph {
        DirectGraph {
            service_id: SERVICE.into(),
            graph_id: GRAPH.into(),
        }
    }

    fn routed(checkout: &str) -> impl FnOnce(&Value) -> Result<Value, Value> {
        let checkout = checkout.to_string();
        move |request: &Value| {
            assert_eq!(request["op"], "route", "only the routing is asked");
            Ok(serde_json::json!({
                "kind": "remote", "profileId": "htpc", "serviceId": SERVICE,
                "graphId": GRAPH, "origin": "https://ork.example", "checkout": checkout,
            }))
        }
    }

    fn never(_: &Value) -> Result<Value, Value> {
        panic!("nothing is asked of the bridge when there is nothing to check")
    }

    fn there(path: &str) -> bool {
        !path.starts_with("/gone")
    }

    #[test]
    fn an_associated_checkout_is_where_the_shell_opens() {
        let got = verified_checkout(
            Some(&graph()),
            Some("/work/plans"),
            routed("/work/plans"),
            there,
        );
        assert_eq!(got, Ok("/work/plans".to_string()));
    }

    #[test]
    fn no_checkout_is_an_explicit_unavailable_result_and_nothing_is_asked() {
        for checkout in [None, Some(""), Some("   ")] {
            let refused = verified_checkout(Some(&graph()), checkout, never, there).unwrap_err();
            assert_eq!(refused.code, ORK_NATIVE_UNAVAILABLE);
            assert!(
                refused.message.contains("no local checkout is associated"),
                "{}",
                refused.message
            );
            assert!(refused.message.contains("ork remote associate"));
        }
        let none = verified_checkout(None, Some("/work/plans"), never, there).unwrap_err();
        assert!(none.message.contains("no graph is selected"));
    }

    #[test]
    fn a_window_key_or_a_relative_path_is_never_a_place_to_open_a_shell() {
        for path in [
            "remote:svc_0123456789abcdef/01M44WRW8H2J0K13FKP91F56ZB",
            "plans",
            "../x",
            "/a\0b",
        ] {
            let refused = verified_checkout(Some(&graph()), Some(path), never, there).unwrap_err();
            assert_eq!(refused.code, ORK_NATIVE_UNAVAILABLE, "{path}");
        }
    }

    #[test]
    fn a_checkout_routed_to_another_graph_or_service_or_to_nothing_is_refused() {
        let other_graph = |_: &Value| {
            Ok(
                serde_json::json!({ "kind": "remote", "serviceId": SERVICE, "graphId": "01M44WRXYPBQMJ77QHXC35JV03", "checkout": "/work/plans" }),
            )
        };
        let other_service = |_: &Value| {
            Ok(
                serde_json::json!({ "kind": "remote", "serviceId": "svc_ffffffffffffffff", "graphId": GRAPH, "checkout": "/work/plans" }),
            )
        };
        let local = |_: &Value| Ok(serde_json::json!({ "kind": "local" }));
        let enclosing = |_: &Value| {
            // The page's path sits inside an associated checkout: the shell
            // opens in the association's own directory or not at all.
            Ok(
                serde_json::json!({ "kind": "remote", "serviceId": SERVICE, "graphId": GRAPH, "checkout": "/work" }),
            )
        };
        for (what, answer) in [
            (
                "another graph",
                verified_checkout(Some(&graph()), Some("/work/plans"), other_graph, there),
            ),
            (
                "another service",
                verified_checkout(Some(&graph()), Some("/work/plans"), other_service, there),
            ),
            (
                "no association",
                verified_checkout(Some(&graph()), Some("/work/plans"), local, there),
            ),
            (
                "an enclosing one",
                verified_checkout(Some(&graph()), Some("/work/plans"), enclosing, there),
            ),
        ] {
            let refused = answer.expect_err(what);
            assert!(
                refused
                    .message
                    .contains("is not this device's associated checkout"),
                "{what}: {}",
                refused.message
            );
        }
    }

    #[test]
    fn a_routing_failure_or_a_missing_directory_starts_nothing() {
        let broken = |_: &Value| {
            Err(serde_json::json!({ "code": "ORK_DEVICE_STATE_INVALID", "message": "unreadable" }))
        };
        let refused =
            verified_checkout(Some(&graph()), Some("/work/plans"), broken, there).unwrap_err();
        assert!(refused.message.contains("unreadable"));
        let gone = verified_checkout(
            Some(&graph()),
            Some("/gone/plans"),
            routed("/gone/plans"),
            there,
        )
        .unwrap_err();
        assert!(gone.message.contains("is not a directory on this device"));
    }
}
