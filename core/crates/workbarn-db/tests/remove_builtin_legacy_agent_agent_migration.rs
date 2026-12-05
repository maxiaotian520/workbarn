use workbarn_db::{IAgentMetadataRepository, SqliteAgentMetadataRepository, init_database_memory};
use sqlx::Row;

/// The exact statement migration 044 ships, so the test exercises the real SQL.
const MIGRATION_044_SQL: &str = include_str!("../migrations/044_remove_builtin_legacy_agent_agent.sql");

async fn count(pool: &sqlx::SqlitePool, sql: &str) -> i64 {
    sqlx::query(sql).fetch_one(pool).await.unwrap().get("n")
}

async fn count_legacy_agent_agent_rows(pool: &sqlx::SqlitePool) -> i64 {
    count(
        pool,
        "SELECT COUNT(*) AS n FROM agent_metadata WHERE agent_type = 'legacy_agent'",
    )
    .await
}

/// Migration 044: a fully migrated database carries no built-in legacy_agent agent.
#[tokio::test]
async fn builtin_legacy_agent_agent_is_absent_after_all_migrations() {
    let db = init_database_memory().await.unwrap();
    let repo = SqliteAgentMetadataRepository::new(db.pool().clone());

    assert!(repo.get("632f31d2").await.unwrap().is_none());
    assert_eq!(count_legacy_agent_agent_rows(db.pool()).await, 0);
    // The other seeded agents are untouched.
    assert!(repo.find_builtin_by_backend("claude").await.unwrap().is_some());
    assert!(repo.find_builtin_by_backend("codex").await.unwrap().is_some());
}

/// Migration 044's statement removes the seeded row from a database that
/// still has it, and leaves historical legacy_agent conversations and their
/// messages in place.
#[tokio::test]
async fn migration_044_drops_seed_row_but_keeps_legacy_conversations() {
    let db = init_database_memory().await.unwrap();
    let pool = db.pool();

    // Put the seed row back the way 001 (+ 030's `agent_id`) left it, next to
    // an unrelated custom row that must survive.
    sqlx::query(
        "INSERT INTO agent_metadata
            (id, agent_id, name, backend, agent_type, agent_source, enabled, sort_order, created_at, updated_at)
         VALUES
            ('632f31d2', '632f31d2', 'Built-in agent', NULL, 'legacy_agent', 'internal', 1, 100, 1, 1),
            ('custom-keep', 'custom-keep', 'Custom', 'custom-keep', 'acp', 'custom', 1, 900, 1, 1)",
    )
    .execute(pool)
    .await
    .unwrap();
    assert_eq!(count_legacy_agent_agent_rows(pool).await, 1);
    let agents_before = count(pool, "SELECT COUNT(*) AS n FROM agent_metadata").await;

    sqlx::query(
        "INSERT INTO conversations (id, user_id, name, type, created_at, updated_at)
         VALUES ('conv_legacy', 'system_default_user', 'legacy', 'legacy_agent', 1, 1)",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO messages (id, conversation_id, type, content, created_at)
         VALUES ('msg_legacy', 'conv_legacy', 'text', '{}', 1)",
    )
    .execute(pool)
    .await
    .unwrap();

    sqlx::raw_sql(MIGRATION_044_SQL).execute(pool).await.unwrap();

    assert_eq!(count_legacy_agent_agent_rows(pool).await, 0);
    assert_eq!(
        count(pool, "SELECT COUNT(*) AS n FROM agent_metadata").await,
        agents_before - 1,
        "only the legacy_agent row is removed"
    );
    assert_eq!(
        count(
            pool,
            "SELECT COUNT(*) AS n FROM agent_metadata WHERE id = 'custom-keep'"
        )
        .await,
        1
    );

    let conversation_type: String = sqlx::query("SELECT type FROM conversations WHERE id = 'conv_legacy'")
        .fetch_one(pool)
        .await
        .unwrap()
        .get("type");
    assert_eq!(conversation_type, "legacy_agent");
    assert_eq!(
        count(
            pool,
            "SELECT COUNT(*) AS n FROM messages WHERE conversation_id = 'conv_legacy'"
        )
        .await,
        1
    );

    // Idempotent: applying the statement again changes nothing.
    sqlx::raw_sql(MIGRATION_044_SQL).execute(pool).await.unwrap();
    assert_eq!(count_legacy_agent_agent_rows(pool).await, 0);
    assert_eq!(
        count(pool, "SELECT COUNT(*) AS n FROM agent_metadata").await,
        agents_before - 1
    );
}
