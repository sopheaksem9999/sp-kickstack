// Requirement run settings: CLI, model, effort, target branch, merge policy.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase, type AppDatabase } from '../db/index.js';
import { ProjectService } from './projectService.js';
import { RequirementService } from './requirementService.js';
import { SettingsService } from './settingsService.js';
import { RunStore } from '../localEngine/runStore.js';
import { CreateRequirementInputSchema } from '@sp-kickstack/shared';

let db: AppDatabase;
let requirements: RequirementService;
let ws: string;

beforeEach(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-run-settings-'));
  db = initDatabase(':memory:');
  requirements = new RequirementService(db, ws);
  new ProjectService(db).registerProject({ name: 'backend', repo_path: '/r/b', engine_type: 'manual' });
});
afterEach(() => {
  db.close();
  fs.rmSync(ws, { recursive: true, force: true });
});

const create = () =>
  requirements.createRequirement({ title: 'Rides', goal: 'Track rides', acceptance_criteria: ['a'], affected_projects: ['backend'], priority: 'normal' });

describe('requirement run settings: storage', () => {
  it('starts with no CLI and no target branch', () => {
    expect(create()).toMatchObject({ agent_cli: null, target_branch: null });
  });

  it('defaults the task branch pattern to the requirement ID and pushing to on', () => {
    expect(new SettingsService(db).getBranchMergeSettings()).toMatchObject({ task_branch_pattern: '{req}', push_branches: true });
  });

  it('keeps a target branch given at creation, and checks its name', () => {
    const req = requirements.createRequirement({
      title: 'Rides', goal: 'g', acceptance_criteria: ['a'], affected_projects: ['backend'], priority: 'normal', target_branch: 'release/1.3',
    });
    expect(req.target_branch).toBe('release/1.3');
    expect(() => CreateRequirementInputSchema.parse({ title: 'T', goal: 'g', affected_projects: ['backend'], target_branch: 'bad..name' })).toThrow();
  });

  it('stores agent_cli, agent_model, and agent_effort at creation', () => {
    const req = requirements.createRequirement({
      title: 'Rides', goal: 'g', acceptance_criteria: ['a'], affected_projects: ['backend'], priority: 'normal',
      agent_cli: 'agy-cli', agent_model: 'gemini-3.8-flash', agent_effort: 'high',
    });
    expect(req).toMatchObject({ agent_cli: 'agy-cli', agent_model: 'gemini-3.8-flash', agent_effort: 'high' });
    expect(requirements.getRequirement(req.id)).toMatchObject({ agent_cli: 'agy-cli', agent_model: 'gemini-3.8-flash', agent_effort: 'high' });
  });

  it('updates agent_cli, agent_model, and agent_effort via updateRequirement', () => {
    const req = create();
    expect(req.agent_cli).toBeNull();
    const updated = requirements.updateRequirement(req.id, {
      agent_cli: 'claude-cli', agent_model: 'sonnet', agent_effort: 'max',
    });
    expect(updated).toMatchObject({ agent_cli: 'claude-cli', agent_model: 'sonnet', agent_effort: 'max' });
    expect(requirements.getRequirement(req.id)).toMatchObject({ agent_cli: 'claude-cli', agent_model: 'sonnet', agent_effort: 'max' });
  });

  it('remembers the preferred CLI of a local run', () => {
    const run = new RunStore(db).create({ bridgeTaskId: 1, project: 'backend', title: 'T', bodyMd: 'B', preferredCli: 'agy-cli' });
    expect(run.preferred_cli).toBe('agy-cli');
  });
});

describe('default target branch (Settings → Git & Branch Rules)', () => {
  const base = { title: 'Rides', goal: 'g', acceptance_criteria: ['a'], affected_projects: ['backend'], priority: 'normal' as const };

  it('is empty by default, trimmed when saved, and refuses a bad branch name', () => {
    const settings = new SettingsService(db);
    expect(settings.getBranchMergeSettings().default_target_branch).toBe('');
    expect(settings.updateBranchMergeSettings({ default_target_branch: ' release/1.3 ' }).default_target_branch).toBe('release/1.3');
    expect(() => settings.updateBranchMergeSettings({ default_target_branch: 'bad..name' })).toThrow();
  });

  it('a new requirement starts with it unless it names a target, or none (null)', () => {
    new SettingsService(db).updateBranchMergeSettings({ default_target_branch: 'release/1.3' });
    expect(requirements.createRequirement(base).target_branch).toBe('release/1.3');
    expect(requirements.createRequirement({ ...base, target_branch: 'hotfix/2' }).target_branch).toBe('hotfix/2');
    expect(requirements.createRequirement({ ...base, target_branch: null }).target_branch).toBeNull();
  });
});

describe('requirement run settings: saving', () => {
  const addTask = (reqId: string, branch: string) =>
    db.prepare("INSERT INTO bridge_tasks (req_id, project, role, title, status, branch, created_at, updated_at) VALUES (?, 'backend', 'goal', 'T', 'queued', ?, 'x', 'x')")
      .run(reqId, branch).lastInsertRowid;

  it('saves, keeps what is not sent and clears what is null', () => {
    const req = create();
    requirements.updateRunSettings(req.id, { agent_cli: 'agy-cli', agent_model: 'gemini-3.8-flash', agent_effort: 'high', target_branch: 'release/1.3', merge_policy: 'auto_merge' });
    expect(requirements.updateRunSettings(req.id, { agent_effort: null })).toMatchObject({
      agent_cli: 'agy-cli', agent_model: 'gemini-3.8-flash', agent_effort: null, target_branch: 'release/1.3', merge_policy: 'auto_merge',
    });
    expect(requirements.updateRunSettings(req.id, { target_branch: null }).target_branch).toBeNull();
  });

  it('refuses a bad branch name and a task branch as the target', () => {
    const req = create();
    expect(() => requirements.updateRunSettings(req.id, { target_branch: '../x' })).toThrow(/cannot contain/);
    const other = create();
    const taskId = addTask(other.id, 'REQ-OTHER');
    expect(() => requirements.updateRunSettings(req.id, { target_branch: 'REQ-OTHER' })).toThrow(`REQ-OTHER is the branch of task #${taskId}; choose another target branch`);
  });

  it('locks the target branch after fan-out but keeps the rest editable', () => {
    const req = create();
    requirements.updateRunSettings(req.id, { target_branch: 'release/1.3' });
    addTask(req.id, req.id);
    expect(() => requirements.updateRunSettings(req.id, { target_branch: 'release/2.0' })).toThrow(
      `${req.id} was already fanned out to release/1.3; the target branch cannot change (create a new requirement for another branch)`
    );
    expect(requirements.updateRunSettings(req.id, { target_branch: 'release/1.3', agent_cli: 'claude-cli' })).toMatchObject({ target_branch: 'release/1.3', agent_cli: 'claude-cli' });
  });

  it('refuses changes once the requirement is done or cancelled', () => {
    const req = create();
    requirements.updateStatus(req.id, 'cancelled');
    expect(() => requirements.updateRunSettings(req.id, { agent_cli: 'agy-cli' })).toThrow(`${req.id} is cancelled; its run settings can no longer change`);
  });
});
