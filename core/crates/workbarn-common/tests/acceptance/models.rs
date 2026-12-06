use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::{Value, json};
use workbarn_common::constants::{
    BODY_LIMIT, COOKIE_MAX_AGE_DAYS, COOKIE_NAME, CSRF_COOKIE_NAME, CSRF_HEADER_NAME, DEFAULT_HOST, DEFAULT_PORT,
    REFRESH_COOKIE_MAX_AGE_DAYS, REFRESH_COOKIE_NAME, REFRESH_COOKIE_PATH, UPLOAD_MAX_SIZE, WORKBARN_FILES_MARKER,
    WORKBARN_SESSION_MESSAGE_END_MARKER, WORKBARN_SESSION_MESSAGE_MARKER, WORKBARN_SESSIONS_END_MARKER,
    WORKBARN_SESSIONS_MARKER,
};
use workbarn_common::{
    CommandSpec, Confirmation, ConfirmationOption, EnvVar, OnConversationDelete, OnConversationTurnCancelled,
    PaginatedResult, ProviderWithModel, TurnCancelCause,
};

#[test]
fn provider_with_model_keeps_a_null_use_model_and_reads_old_rows() {
    let selection = ProviderWithModel {
        provider_id: "p".to_owned(),
        model: "m".to_owned(),
        use_model: None,
    };
    assert_eq!(
        serde_json::to_value(&selection).unwrap(),
        json!({"provider_id": "p", "model": "m", "use_model": null})
    );

    let old_row: ProviderWithModel = serde_json::from_str(r#"{"provider_id":"p1","model":"m1"}"#).unwrap();
    assert_eq!(
        old_row,
        ProviderWithModel {
            provider_id: "p1".to_owned(),
            model: "m1".to_owned(),
            use_model: None,
        }
    );

    let with_extras: ProviderWithModel =
        serde_json::from_str(r#"{"provider_id":"p1","model":"m1","use_model":"m2","legacy":[1,2]}"#).unwrap();
    assert_eq!(with_extras.use_model.as_deref(), Some("m2"));
    assert_eq!(with_extras.clone(), with_extras);
}

fn confirmation(questions: Option<Value>) -> Confirmation {
    Confirmation {
        id: "c1".to_owned(),
        call_id: "call-1".to_owned(),
        title: None,
        action: Some("exec".to_owned()),
        description: "Run a command".to_owned(),
        command_type: None,
        options: vec![
            ConfirmationOption {
                label: "Allow".to_owned(),
                value: json!(true),
                params: None,
            },
            ConfirmationOption {
                label: "Always".to_owned(),
                value: json!("always"),
                params: Some(HashMap::from([("scope".to_owned(), "session".to_owned())])),
            },
            ConfirmationOption {
                label: "Custom".to_owned(),
                value: json!({"mode": "plan", "steps": [1, 2]}),
                params: None,
            },
        ],
        questions,
    }
}

#[test]
fn confirmation_omits_absent_questions_but_keeps_other_nulls() {
    let value = serde_json::to_value(confirmation(None)).unwrap();
    let object = value.as_object().unwrap();
    assert!(!object.contains_key("questions"));
    assert_eq!(object["title"], Value::Null);
    assert_eq!(object["command_type"], Value::Null);
    assert_eq!(object["action"], "exec");
    assert_eq!(object["call_id"], "call-1");

    assert_eq!(
        value["options"][0],
        json!({"label": "Allow", "value": true, "params": null})
    );
    assert_eq!(
        value["options"][1],
        json!({"label": "Always", "value": "always", "params": {"scope": "session"}})
    );
    assert_eq!(value["options"][2]["value"], json!({"mode": "plan", "steps": [1, 2]}));

    let parsed: Confirmation = serde_json::from_value(value).unwrap();
    assert!(parsed.questions.is_none());
    assert_eq!(parsed.options.len(), 3);
    assert_eq!(parsed.options[1].params.as_ref().unwrap()["scope"], "session");
}

#[test]
fn confirmation_round_trips_questions() {
    let questions = json!([{"question": "Which mode?", "options": [{"label": "A"}, {"label": "B"}]}]);
    let value = serde_json::to_value(confirmation(Some(questions.clone()))).unwrap();
    assert_eq!(value["questions"], questions);

    let parsed: Confirmation = serde_json::from_value(value).unwrap();
    assert_eq!(parsed.questions, Some(questions));
    assert_eq!(parsed.clone().id, "c1");
}

#[test]
fn confirmation_reads_minimal_json() {
    let parsed: Confirmation = serde_json::from_str(
        r#"{"id":"c","call_id":"k","description":"d","options":[{"label":"Ok","value":{"a":1}}],"unknown":true}"#,
    )
    .unwrap();
    assert!(parsed.title.is_none() && parsed.action.is_none() && parsed.command_type.is_none());
    assert!(parsed.questions.is_none());
    assert_eq!(parsed.options[0].value, json!({"a": 1}));
    assert!(parsed.options[0].params.is_none());
}

#[test]
fn paginated_result_shape() {
    let page = PaginatedResult {
        items: vec![1, 2, 3],
        total: 10,
        has_more: true,
    };
    assert_eq!(
        serde_json::to_string(&page).unwrap(),
        r#"{"items":[1,2,3],"total":10,"has_more":true}"#
    );

    let parsed: PaginatedResult<u32> = serde_json::from_str(r#"{"items":[1,2],"total":5,"has_more":true}"#).unwrap();
    assert_eq!(parsed.items, [1, 2]);
    assert_eq!(parsed.total, 5);
    assert!(parsed.has_more);

    let empty = PaginatedResult::<String> {
        items: Vec::new(),
        total: 0,
        has_more: false,
    };
    assert_eq!(
        serde_json::to_value(empty.clone()).unwrap(),
        json!({"items": [], "total": 0, "has_more": false})
    );
}

#[test]
fn env_var_shape() {
    let var = EnvVar {
        name: "PATH".to_owned(),
        value: "/bin".to_owned(),
    };
    assert_eq!(
        serde_json::to_value(&var).unwrap(),
        json!({"name": "PATH", "value": "/bin"})
    );
    let parsed: EnvVar = serde_json::from_str(r#"{"name":"PATH","value":"/bin"}"#).unwrap();
    assert_eq!(parsed, var);
}

#[test]
fn command_spec_default_and_equality() {
    let empty = CommandSpec::default();
    assert_eq!(empty.command, PathBuf::new());
    assert!(empty.args.is_empty());
    assert!(empty.env.is_empty());
    assert!(empty.cwd.is_none());

    let build = || CommandSpec {
        command: PathBuf::from("node"),
        args: vec!["--version".to_owned()],
        env: vec![EnvVar {
            name: "A".to_owned(),
            value: "1".to_owned(),
        }],
        cwd: Some("/work".to_owned()),
    };
    assert_eq!(build(), build());
    assert_eq!(build().clone(), build());
    assert_ne!(build(), empty);
    assert_ne!(build(), CommandSpec { cwd: None, ..build() });
}

// Callers use the numeric constants inside constant expressions.
const REFRESH_SECONDS: u64 = REFRESH_COOKIE_MAX_AGE_DAYS as u64 * 24 * 60 * 60;

#[test]
fn constants_have_their_contract_values() {
    assert_eq!(WORKBARN_FILES_MARKER, "[[WORKBARN_FILES]]");
    assert_eq!(WORKBARN_SESSIONS_MARKER, "[[WORKBARN_SESSIONS]]");
    assert_eq!(WORKBARN_SESSIONS_END_MARKER, "[[/WORKBARN_SESSIONS]]");
    assert_eq!(WORKBARN_SESSION_MESSAGE_MARKER, "[[WORKBARN_SESSION_MESSAGE]]");
    assert_eq!(WORKBARN_SESSION_MESSAGE_END_MARKER, "[[/WORKBARN_SESSION_MESSAGE]]");

    assert_eq!(COOKIE_NAME, "workbarn-session");
    assert_eq!(COOKIE_MAX_AGE_DAYS, 30u32);
    assert_eq!(CSRF_COOKIE_NAME, "workbarn-csrf-token");
    assert_eq!(CSRF_HEADER_NAME, "x-csrf-token");
    assert_eq!(REFRESH_COOKIE_NAME, "workbarn-refresh");
    assert_eq!(REFRESH_COOKIE_PATH, "/api/auth/refresh");
    assert_eq!(REFRESH_COOKIE_MAX_AGE_DAYS, 30u32);

    assert_eq!(DEFAULT_HOST, "127.0.0.1");
    assert_eq!(DEFAULT_PORT, 25808u16);
    assert_eq!(BODY_LIMIT, 10_485_760usize);
    assert_eq!(UPLOAD_MAX_SIZE, 31_457_280usize);

    assert_eq!(u64::from(COOKIE_MAX_AGE_DAYS), 30);
    assert_eq!(REFRESH_SECONDS, 2_592_000);
}

#[derive(Default)]
struct Recorder {
    events: Mutex<Vec<String>>,
}

#[async_trait]
impl OnConversationDelete for Recorder {
    async fn on_conversation_deleted(&self, user_id: &str, conversation_id: &str) {
        tokio::task::yield_now().await;
        self.events
            .lock()
            .unwrap()
            .push(format!("deleted {user_id}/{conversation_id}"));
    }
}

#[async_trait]
impl OnConversationTurnCancelled for Recorder {
    async fn on_turn_cancelled(&self, user_id: &str, conversation_id: &str, turn_id: &str, cause: TurnCancelCause) {
        tokio::task::yield_now().await;
        self.events
            .lock()
            .unwrap()
            .push(format!("cancelled {user_id}/{conversation_id}/{turn_id} {cause:?}"));
    }
}

#[tokio::test]
async fn delete_hook_is_object_safe_and_its_future_is_send() {
    let recorder = Arc::new(Recorder::default());
    let hook: Arc<dyn OnConversationDelete> = recorder.clone();

    tokio::spawn(async move { hook.on_conversation_deleted("user_1", "conv_1").await })
        .await
        .unwrap();

    assert_eq!(*recorder.events.lock().unwrap(), ["deleted user_1/conv_1"]);
}

#[tokio::test]
async fn turn_cancel_hook_is_object_safe_and_its_future_is_send() {
    let recorder = Arc::new(Recorder::default());
    let hooks: Vec<Arc<dyn OnConversationTurnCancelled>> = vec![recorder.clone(), recorder.clone()];

    tokio::spawn(async move {
        for (hook, cause) in hooks
            .iter()
            .zip([TurnCancelCause::UserRequested, TurnCancelCause::RuntimeRestart])
        {
            hook.on_turn_cancelled("user_1", "conv_1", "turn_1", cause).await;
        }
    })
    .await
    .unwrap();

    assert_eq!(
        *recorder.events.lock().unwrap(),
        [
            "cancelled user_1/conv_1/turn_1 UserRequested",
            "cancelled user_1/conv_1/turn_1 RuntimeRestart"
        ]
    );
    assert_ne!(TurnCancelCause::UserRequested, TurnCancelCause::RuntimeRestart);
    let cause = TurnCancelCause::UserRequested;
    let copy = cause;
    assert_eq!(cause, copy);
}
