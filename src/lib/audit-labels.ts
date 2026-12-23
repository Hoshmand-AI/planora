// The audit log on the Organization page: what each recorded action is called, and the groups it can be filtered by.
// src/lib/audit-labels.test.ts fails when an action is recorded without a name or a group here.

export const ACTION_LABELS: Record<string, string> = {
  'auth.signin': 'Signed in', 'auth.signout': 'Signed out', 'auth.signin_failed': 'Failed sign-in', 'auth.locked': 'Account locked', 'auth.mfa_failed': 'Failed verification code',
  'org.created': 'Organization created', 'org.settings_changed': 'Changed policies', 'org.renamed': 'Renamed organization', 'org.ownership_transferred': 'Transferred ownership',
  'beta.plan_changed': 'Plan changed by RunF9', 'mailbox.connected': 'Connected a mailbox', 'mailbox.disconnected': 'Disconnected a mailbox', 'mailbox.synced': 'Read a mailbox', 'mailbox.connect_failed': 'Mailbox sign-in failed', 'member.invited': 'Invited a member', 'member.joined': 'Joined', 'member.role_changed': 'Changed a role', 'member.removed': 'Removed a member', 'member.invite_revoked': 'Revoked an invitation', 'member.unlocked': 'Unlocked a member',
  'plan.created': 'Created plan', 'plan.deleted': 'Deleted plan', 'plan.answer': 'Answered', 'plan.note': 'Added a note', 'plan.generate': 'Generated schedule', 'plan.generate_fresh': 'Rebuilt schedule',
  'plan.review': 'Reviewed', 'plan.publish': 'Published baseline', 'plan.decision': 'Quality decision', 'plan.recovery': 'Applied recovery option', 'plan.export': 'Exported', 'plan.ai_suggest': 'AI follow-up questions',
  'schedule.upload': 'Uploaded schedule', 'schedule.upload_duplicate': 'Uploaded a duplicate file', 'schedule.delete': 'Deleted schedule', 'schedule.tag': 'Tagged schedule', 'schedule.data_question': 'Answered data question', 'schedule.activity_category': 'Corrected activity category', 'schedule.dcma_decision': 'Quality decision',
  'account.password_changed': 'Changed password', 'account.mfa_enabled': 'Turned on 2-step', 'account.mfa_disabled': 'Turned off 2-step', 'account.sessions_revoked': 'Signed out other devices', 'account.session_revoked': 'Signed out a device',
  'ai.request': 'AI request', 'audit.verified': 'Verified audit log', 'audit.chain_broken': 'Audit log verification FAILED', 'apikey.created': 'Created API key', 'apikey.revoked': 'Revoked API key', 'webhook.created': 'Added webhook', 'webhook.deleted': 'Removed webhook', 'webhook.enabled': 'Re-enabled webhook', 'webhook.tested': 'Sent webhook test', 'account.email_verified': 'Verified email address', 'org.quality_rules_changed': 'Changed quality rules', 'audit.exported': 'Exported audit log', 'privacy.organization_exported': 'Exported organization data', 'privacy.personal_data_exported': 'Exported personal data', 'privacy.account_deleted': 'Deleted account', 'retention.purge': 'Retention clean-up',
  'org.sso_changed': 'Changed single sign-on', 'org.saml_changed': 'Changed SAML single sign-on', 'org.saml_tested': 'Tested SAML sign-in', 'auth.sso_failed': 'Failed single sign-on',
  'scim.user_created': 'Provisioned a member (SCIM)', 'scim.user_updated': 'Updated a member (SCIM)', 'scim.user_deprovisioned': 'Deprovisioned a member (SCIM)', 'scim.user_reactivated': 'Reactivated a member (SCIM)', 'scim.user_deleted': 'Deleted a member (SCIM)', 'scim.token_created': 'Created SCIM token', 'scim.token_revoked': 'Revoked SCIM token',
  'standards.run': 'Recorded a standards assessment',
  'workspace.created': 'Created workspace', 'workspace.updated': 'Changed workspace', 'workspace.deleted': 'Deleted workspace', 'workspace.member_added': 'Added to workspace', 'workspace.member_removed': 'Removed from workspace', 'workspace.member_restriction_changed': 'Changed workspace limit', 'workspace.item_assigned': 'Moved to workspace',
  'account.mfa_recovery_regenerated': 'Made new recovery codes', 'account.profile_updated': 'Changed their profile',
  'ai.blocked_restricted_data': 'Kept restricted data from AI',
  'auth.login_refused_beta': 'Sign-in refused (no RunF9 access)', 'auth.password_reset': 'Reset password', 'auth.password_reset_requested': 'Asked for a password reset',
  'beta.access_restored': 'RunF9 access restored', 'beta.access_revoked': 'RunF9 access removed', 'beta.invite_accepted': 'Accepted a RunF9 invitation', 'beta.invite_created': 'RunF9 invitation created', 'beta.invite_revoked': 'RunF9 invitation revoked',
  'brief.digest_sent': 'Morning brief sent', 'brief.emailed': 'Emailed the daily brief', 'brief.subscribed': 'Subscribed to the morning brief', 'brief.unsubscribed': 'Unsubscribed from the morning brief',
  'document.uploaded': 'Added a project record', 'document.received': 'Received a project record', 'document.deleted': 'Deleted a project record', 'document.trust_changed': 'Changed a record’s approval', 'document.requirement_confirmed': 'Confirmed a contract requirement', 'document.requirement_dismissed': 'Dismissed a contract requirement',
  'feedback.sent': 'Sent feedback', 'feedback.status_changed': 'Changed feedback status', 'inbox.created': 'Created a project inbox', 'inbox.revoked': 'Turned off a project inbox',
  'plan.classification_refused': 'Refused: plan marking', 'plan.edit_previewed': 'Previewed a plan change', 'plan.level': 'Leveled plan resources', 'plan.prefill_proposed': 'Answers proposed from a document',
  'privacy.organization_deleted': 'Deleted the organization',
  'program.created': 'Created master schedule', 'program.updated': 'Changed master schedule', 'program.deleted': 'Deleted master schedule', 'program.exported': 'Exported master schedule', 'program.project_added': 'Added a project to a master schedule', 'program.project_updated': 'Changed a project in a master schedule',
  'program.project_removed': 'Removed a project from a master schedule', 'program.item_created': 'Added a master schedule item', 'program.item_updated': 'Changed a master schedule item', 'program.item_deleted': 'Deleted a master schedule item',
  'register.item_created': 'Added a register item', 'register.item_updated': 'Changed a register item', 'register.item_closed': 'Closed a register item', 'register.item_reopened': 'Reopened a register item', 'register.item_deleted': 'Deleted a register item', 'sample.removed': 'Removed the sample project',
  'schedule.upload_refused': 'Refused an upload', 'schedule.classification_refused': 'Refused: schedule marking', 'schedule.classification': 'Changed security marking', 'schedule.relabel': 'Renamed schedule update', 'schedule.data_date': 'Changed data date', 'schedule.progress_mode': 'Changed out-of-sequence progress rule',
  'schedule.finish_milestone': 'Changed contract milestone', 'schedule.required_finish': 'Changed required finish', 'schedule.contract_target_carried': 'Contract milestone carried to a new update', 'schedule.baseline': 'Changed baseline', 'schedule.baseline_choice': 'Changed baseline choice', 'schedule.project_baseline': 'Changed project baseline',
  'schedule.project_comparison': 'Changed comparison schedule', 'schedule.origin': 'Changed where the file came from', 'schedule.history': 'Changed use in firm history', 'schedule.reread': 'Read the file again', 'schedule.edit': 'Edited schedule', 'schedule.edit_previewed': 'Previewed a schedule edit',
  'schedule.edit_revert': 'Reverted a schedule edit', 'schedule.level': 'Leveled resources', 'schedule.level_revert': 'Removed the leveled scenario', 'schedule.risk_inputs': 'Changed risk ranges or events', 'schedule.compare': 'Compared updates', 'schedule.windows': 'Ran a windows analysis',
  'schedule.evm': 'Read earned value', 'schedule.evm_series': 'Read the earned value trend', 'schedule.export': 'Exported schedule', 'schedule.download_original': 'Downloaded the original file', 'schedule.report': 'Generated a report', 'schedule.report_download': 'Downloaded a report',
  'schedule.review_disposition': 'Reviewed a finding', 'schedule.submission_review': 'Reviewed the submission',
  'site.capture_created': 'Added a site capture', 'site.capture_deleted': 'Deleted a site capture', 'site.plan_added': 'Added a site drawing', 'site.plan_updated': 'Changed a site drawing', 'site.plan_deleted': 'Deleted a site drawing', 'site.room_codes_printed': 'Printed room codes',
  'storage.connected': 'Connected cloud storage', 'storage.connect_failed': 'Cloud storage connection failed', 'storage.tested': 'Tested cloud storage', 'storage.removed': 'Removed cloud storage',
  'tia.event_create': 'Added a delay event', 'tia.event_update': 'Changed a delay event', 'tia.event_delete': 'Deleted a delay event', 'tia.fragnet_draft': 'Drafted a fragnet from a document', 'tia.run': 'Ran a time impact analysis', 'tia.accept': 'Accepted a time impact analysis',
  'tia.reject': 'Rejected a time impact analysis', 'tia.narrative': 'Wrote a time impact narrative', 'tia.report': 'Downloaded a time impact report',
}

/** The filter's groups: an action's prefix (GET /api/audit?action=…) and its name. */
export const AUDIT_FILTERS: readonly (readonly [string, string])[] = [
  ['', 'All activity'], ['auth.', 'Sign-ins'], ['account.', 'Accounts'], ['member.', 'Members'], ['org.', 'Organization'],
  ['workspace.', 'Workspaces'], ['scim.', 'Provisioning (SCIM)'], ['plan.', 'Plans'], ['schedule.', 'Schedules'], ['program.', 'Master schedules'],
  ['tia.', 'Time impact analysis'], ['register.', 'Register'], ['standards.', 'Standards assessments'], ['document.', 'Project records'], ['site.', 'Site'],
  ['brief.', 'Daily brief'], ['ai.', 'AI requests'], ['inbox.', 'Project inboxes'], ['mailbox.', 'Mailboxes'], ['storage.', 'Cloud storage'],
  ['apikey.', 'API keys'], ['webhook.', 'Webhooks'], ['privacy.', 'Privacy'], ['retention.', 'Retention'], ['audit.', 'Audit log'],
  ['beta.', 'RunF9 access'], ['feedback.', 'Feedback'], ['sample.', 'Sample project'],
]

export const actionLabel = (a: string) => ACTION_LABELS[a] || (a.startsWith('plan.override') ? 'Override' : a)
