use std::time::Duration;

use workbarn_api_types::{TeamChildTurnPayload, TeamRunStatus};

use super::*;
use crate::events::TEAM_CHILD_TURN_CANCELLED_EVENT;
use crate::team_run::target_role_for;
use crate::types::{MailboxMessageType, USER_SENDER_ID};
use crate::work_coordinator::{BatchCancelTarget, HaltWorkResult};

/// A polite cancel gets this long; after that the agent process is ended anyway.
const CANCEL_TIMEOUT: Duration = Duration::from_secs(3);
/// The stop is repeated for work an agent handed out in the moment before it was ended.
const MAX_PASSES: usize = 3;

impl TeamSessionService {
    /// The user's stop button: ends the work of the whole team, or of one
    /// teammate when `slot_id` names one, together with everything the agents
    /// started themselves (sub-agents, background commands).
    ///
    /// Cancelling a turn alone is not enough. The next queued message would start
    /// another turn at once, the other members would go on, and sub-agents and
    /// background commands live in the agent's process and outlive its turn. So
    /// the slots are halted first, then the turns are cancelled, then each agent
    /// process is replaced (its session is resumed, nothing is forgotten).
    ///
    /// Afterwards the team waits for the user. A single stopped teammate stays
    /// paused until the user or the lead addresses it on purpose.
    pub async fn stop_work(&self, user_id: &str, team_id: &str, slot_id: Option<&str>) -> Result<(), TeamError> {
        let team = self.load_owned_team(user_id, team_id).await?;
        let named = match slot_id {
            Some(slot_id) => Some(
                team.agents
                    .iter()
                    .find(|agent| agent.slot_id == slot_id)
                    .ok_or_else(|| TeamError::AgentNotFound(slot_id.to_owned()))?,
            ),
            None => None,
        };
        let teammate = named.filter(|agent| agent.role != TeammateRole::Lead);
        let members = match teammate {
            Some(agent) => vec![agent.clone()],
            None => team.agents.clone(),
        };
        info!(
            team_id,
            slot_id,
            member_count = members.len(),
            "team work stop requested by user"
        );

        let Some(session) = self.sessions.get(team_id).map(|entry| Arc::clone(&entry.session)) else {
            // No live session: nothing is queued, but a process may be left over.
            self.end_processes(&members).await;
            return Ok(());
        };
        if teammate.is_none()
            && let Some(run_id) = session.team_run_manager().current_active_run_id()
        {
            // Only so the run ends as cancelled; it may just have ended by itself.
            let _ = session
                .team_run_manager()
                .begin_cancel(&run_id, Some("user_stop".to_owned()));
        }

        let slot_ids = members.iter().map(|agent| agent.slot_id.clone()).collect::<Vec<_>>();
        for pass in 0..MAX_PASSES {
            let repeated = pass > 0;
            let (halted, assigned_by_team) = halt(&session, &slot_ids, repeated).await?;
            if repeated && halted.cancel_targets.is_empty() {
                break;
            }
            if let Some(agent) = teammate.filter(|_| !repeated && assigned_by_team) {
                leave_note_for_lead(&session, agent).await;
            }
            self.cancel_turns(&session, &members, &halted.cancel_targets).await;
            let affected = members
                .iter()
                .filter(|agent| {
                    !repeated
                        || halted
                            .cancel_targets
                            .iter()
                            .any(|target| target.batch.slot_id == agent.slot_id)
                })
                .cloned()
                .collect::<Vec<_>>();
            self.replace_processes(user_id, team_id, &affected).await;
        }

        if teammate.is_none() {
            session.work_coordinator().resume_slots(&slot_ids);
        }
        for slot_id in &slot_ids {
            session.event_loops().notify(slot_id);
        }
        info!(team_id, slot_id, "team work stopped by user");
        Ok(())
    }

    async fn cancel_turns(&self, session: &TeamSession, members: &[TeamAgent], targets: &[BatchCancelTarget]) {
        let cancels = targets.iter().filter_map(|target| {
            let turn_id = target.turn_id.clone()?;
            let agent = members.iter().find(|agent| agent.slot_id == target.batch.slot_id)?;
            Some(async move {
                let cancel =
                    session
                        .cancellation_port()
                        .cancel_agent_turn(session.user_id(), &agent.conversation_id, &turn_id);
                match tokio::time::timeout(CANCEL_TIMEOUT, cancel).await {
                    Ok(Ok(())) => {}
                    Ok(Err(error)) => warn!(
                        slot_id = %agent.slot_id,
                        turn_id,
                        error = %error,
                        "turn cancel failed on user stop; ending the agent process"
                    ),
                    Err(_) => warn!(
                        slot_id = %agent.slot_id,
                        turn_id,
                        "turn cancel timed out on user stop; ending the agent process"
                    ),
                }
                for team_run_id in &target.batch.team_run_ids {
                    session.team_event_emitter().broadcast_child_turn(
                        TEAM_CHILD_TURN_CANCELLED_EVENT,
                        TeamChildTurnPayload {
                            team_id: session.team_id().to_owned(),
                            team_run_id: team_run_id.clone(),
                            slot_id: agent.slot_id.clone(),
                            role: target_role_for(agent.role),
                            conversation_id: agent.conversation_id.clone(),
                            turn_id: turn_id.clone(),
                            status: TeamRunStatus::Cancelled,
                            reason: None,
                            replacement_message_id: None,
                        },
                    );
                }
            })
        });
        futures_util::future::join_all(cancels).await;
    }

    /// Ends the process of every given member that has one and starts it again.
    async fn replace_processes(&self, user_id: &str, team_id: &str, members: &[TeamAgent]) {
        let running = members
            .iter()
            .filter(|agent| self.task_manager.get_task(&agent.conversation_id).is_some());
        futures_util::future::join_all(running.map(|agent| async move {
            let Err(error) = self
                .restart_agent_runtime_inner(user_id, team_id, &agent.slot_id, true)
                .await
            else {
                return;
            };
            // The restart ends the old process first, so after a failed start
            // there is nothing left to end; when it was refused there is.
            warn!(
                team_id,
                slot_id = %agent.slot_id,
                error = %error,
                "agent runtime could not be replaced after user stop; ending its process"
            );
            self.end_processes(std::slice::from_ref(agent)).await;
        }))
        .await;
    }

    async fn end_processes(&self, members: &[TeamAgent]) {
        futures_util::future::join_all(members.iter().map(|agent| {
            self.task_manager
                .kill_and_wait(&agent.conversation_id, Some(AgentKillReason::RuntimeRestart))
        }))
        .await;
    }
}

/// Halts the slots and settles their mailbox, so that nothing of it is delivered
/// later. Also tells whether any of the ended turns was team work (as opposed to
/// a question the user asked that member directly).
async fn halt(
    session: &TeamSession,
    slot_ids: &[String],
    keep_user_work: bool,
) -> Result<(HaltWorkResult, bool), TeamError> {
    // Read before halting: a message the user writes from now on is not part of it.
    let mut settled = Vec::new();
    for slot_id in slot_ids {
        let unread = session.mailbox().peek_unread(session.team_id(), slot_id).await?;
        settled.extend(
            unread
                .into_iter()
                .filter(|message| !keep_user_work || message.from_agent_id != USER_SENDER_ID)
                .map(|message| message.id),
        );
    }
    let halted = session.work_coordinator().halt_slots(slot_ids, keep_user_work);
    let mut assigned_by_team = false;
    for target in &halted.cancel_targets {
        assigned_by_team |= !session.is_user_direct_batch(&target.batch).await;
    }
    for message_id in &halted.terminal_message_ids {
        if !settled.contains(message_id) {
            settled.push(message_id.clone());
        }
    }
    if !settled.is_empty() {
        session.mailbox().mark_read_batch(session.team_id(), &settled).await?;
    }
    Ok((halted, assigned_by_team))
}

/// The lead gets to know with its next turn. It is not woken for it: an idle
/// lead would otherwise go and hand out the stopped work again.
async fn leave_note_for_lead(session: &TeamSession, agent: &TeamAgent) {
    let Some(lead_slot_id) = session.scheduler().find_lead_slot_id().await else {
        return;
    };
    let content = format!(
        "The user stopped {} ({}). Its current and queued work is cancelled. Do not start that work again, \
         yourself or through another member, unless the user asks for it.",
        agent.name, agent.slot_id
    );
    if let Err(error) = session
        .mailbox()
        .write(
            session.team_id(),
            &lead_slot_id,
            &agent.slot_id,
            MailboxMessageType::Message,
            &content,
            Some("Stopped by user"),
        )
        .await
    {
        warn!(slot_id = %agent.slot_id, error = %error, "note about a user stop was not written");
    }
}
