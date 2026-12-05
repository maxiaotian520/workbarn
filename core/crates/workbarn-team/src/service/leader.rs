use super::*;

impl TeamSessionService {
    /// Make `slot_id` the team lead; the previous lead becomes a teammate.
    ///
    /// Roles drive the scheduler, the team tools each member may call and the
    /// role prompt, all of which a running session captured when it started.
    /// The roster is therefore persisted first and the live session (if any) is
    /// stopped: the next `ensure_session` rebuilds it from the roster, and every
    /// member receives its (new) role prompt with its next wake.
    pub async fn set_leader(&self, user_id: &str, team_id: &str, slot_id: &str) -> Result<(), TeamError> {
        let lock = self
            .add_agent_locks
            .entry(team_id.to_owned())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone();
        let _guard = lock.lock().await;

        let mut team = self.load_owned_team(user_id, team_id).await?;
        if !team.agents.iter().any(|agent| agent.slot_id == slot_id) {
            return Err(TeamError::AgentNotFound(slot_id.into()));
        }
        let already_lead = team
            .agents
            .iter()
            .any(|agent| agent.slot_id == slot_id && agent.role == TeammateRole::Lead)
            && team.lead_agent_id.as_deref() == Some(slot_id);
        if already_lead {
            return Ok(());
        }

        for agent in &mut team.agents {
            agent.role = if agent.slot_id == slot_id {
                TeammateRole::Lead
            } else {
                TeammateRole::Teammate
            };
        }
        self.repo
            .update_team(
                user_id,
                team_id,
                &UpdateTeamParams {
                    agents: Some(serde_json::to_string(&team.agents)?),
                    lead_agent_id: Some(slot_id.to_owned()),
                    ..Default::default()
                },
            )
            .await?;
        info!(team_id, slot_id, "team lead changed; restarting session on next ensure");

        self.stop_session_unchecked(team_id);
        Ok(())
    }
}
