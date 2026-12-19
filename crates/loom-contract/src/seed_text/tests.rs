use super::*;

#[test]
fn embedded_text_parses_and_is_complete() {
    let t = seed_text();
    for prompt in [&t.setup.assistant, &t.setup.lead, &t.setup.auditor, &t.setup.companion, &t.platform.lead, &t.platform.audit] {
        assert!(!prompt.current.is_empty());
    }
    assert_eq!(t.platform.agents.len(), 2);
    assert_eq!(t.platform.refresh.len(), 2);
}

#[test]
fn each_prompt_keeps_every_shipped_value_and_none_is_the_current_one() {
    let t = seed_text();
    let counts = [
        (&t.setup.assistant, 4),
        (&t.setup.lead, 1),
        (&t.setup.auditor, 3),
        (&t.setup.companion, 2),
        (&t.platform.lead, 3),
        (&t.platform.audit, 4),
    ];
    for (prompt, expected) in counts {
        assert_eq!(prompt.prior.len(), expected, "{}", prompt.current.chars().take(40).collect::<String>());
        assert!(!prompt.prior.contains(&prompt.current));
    }
}

#[test]
fn the_setup_checklist_is_the_five_cards_in_order() {
    let titles: Vec<&str> = seed_text().setup.checklist.iter().map(|c| c.title.as_str()).collect();
    assert_eq!(
        titles,
        ["Pick what you want to build", "Create your first project", "Add your agents", "Choose your skills", "Spawn a manager and go"]
    );
}

#[test]
fn the_platform_agents_carry_their_prompts_and_the_refresh_table_maps_the_noted_text_to_the_clean_one() {
    let p = &seed_text().platform;
    assert_eq!(p.migration_key, "platform.promptStripPhaseNote");
    let agents: Vec<(&str, &str)> = p.agents.iter().map(|a| (a.name.as_str(), a.profile_name.as_str())).collect();
    assert_eq!(agents, [("Platform Lead", "Platform-lead"), ("Platform Auditor", "Platform-audit")]);
    assert_eq!(p.agents[0].startup_prompt, p.lead.current);
    assert_eq!(p.agents[1].startup_prompt, p.audit.current);
    let lead = &p.refresh["Platform Lead"];
    assert_eq!(lead.clean, p.lead.current);
    assert!(lead.prior.starts_with(&p.lead.prior[0]) && lead.prior.len() > p.lead.prior[0].len() + 2);
    assert!(lead.prior.contains("\n\nNOTE: "));
    assert_eq!(p.refresh["Platform Auditor"].clean, p.audit.current);
}
