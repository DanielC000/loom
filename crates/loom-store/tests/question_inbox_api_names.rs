//! A downstream crate must be able to name every type the question audit, inbox and attachment API takes or returns, and build a `NewQuestion` with attachments.

#![allow(clippy::disallowed_methods, reason = "a test inspects and removes its own temp home synchronously")]

use std::path::PathBuf;

use loom_store::{AuditFilter, ImageDimensions, NewQuestion, QuestionAudit, QuestionInboxItem, Store, StoredAttachment};

struct TempHome(PathBuf);

impl Drop for TempHome {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap_or_default();
    }
}

fn attachment() -> StoredAttachment {
    StoredAttachment {
        id: "0".into(),
        label: "a.png".into(),
        kind: "image".into(),
        size_bytes: 12,
        image_dimensions: Some(ImageDimensions { width: 2, height: 3 }),
        stored_filename: "0-a.png".into(),
        original_path: "/x/a.png".into(),
        opened_at: None,
    }
}

#[tokio::test]
async fn the_audit_inbox_and_attachment_types_are_nameable_outside_the_crate() -> Result<(), Box<dyn std::error::Error>> {
    let dir = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("inbox-names-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).unwrap_or_default();
    std::fs::create_dir_all(&dir)?;
    let home = TempHome(dir);
    let store = Store::boot(&home.0).await?;

    let filter = AuditFilter { exclude_consumed: true, ..AuditFilter::default() };
    let audit: Vec<QuestionAudit> = store.question_audit_list(filter).await?;
    let inbox: Vec<QuestionInboxItem> = store.question_inbox_list(true).await?;
    assert!(audit.is_empty() && inbox.is_empty() && store.question_inbox_get("absent".into()).await?.is_none());

    let filed: Option<StoredAttachment> = store.question_attachment_record("absent".into(), "0".into()).await?;
    assert_eq!(filed, None);
    assert_eq!(store.question_attachment_mark_opened("absent".into(), "0".into(), "t".into()).await?, None);

    let question = NewQuestion {
        id: "q".into(),
        session_id: "absent".into(),
        filed_by_session_id: "absent".into(),
        project_id: "absent".into(),
        kind: "decision".into(),
        title: "t".into(),
        body: "b".into(),
        options_json: None,
        recommendation: None,
        task_id: None,
        permission_action: None,
        permission_scope: None,
        permission_expires_at: None,
        credential_env_var: None,
        provision_target_json: None,
        fulfillment_target_json: None,
        state: "pending".into(),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        answered_at: None,
        attachments: vec![attachment()],
    };
    assert_eq!(question.attachments, [attachment()], "a downstream caller builds a NewQuestion with attachments");
    store.close().await;
    Ok(())
}
