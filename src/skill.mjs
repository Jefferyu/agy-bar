import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SKILL_MARKER = '<!-- agy-bar: managed skill -->';
const SOURCE_SKILL = fileURLToPath(new URL('../skills/agy-bar/SKILL.md', import.meta.url));
const SOURCE_STATS_SKILL = fileURLToPath(new URL('../skills/stats/SKILL.md', import.meta.url));
const SOURCE_SWAP_SKILL = fileURLToPath(new URL('../skills/swap/SKILL.md', import.meta.url));

export function targetSkillPath(home = homedir()) {
  return join(home, '.gemini', 'skills', 'agy-bar', 'SKILL.md');
}

export function targetStatsSkillPath(home = homedir()) {
  return join(home, '.gemini', 'skills', 'stats', 'SKILL.md');
}

export function targetSwapSkillPath(home = homedir()) {
  return join(home, '.gemini', 'skills', 'swap', 'SKILL.md');
}

export function checkSkillConflict(home = homedir()) {
  const dest = targetSkillPath(home);
  if (existsSync(dest)) {
    const existing = readFileSync(dest, 'utf8');
    if (!existing.includes(SKILL_MARKER)) {
      throw new Error(
        `Existing unrelated agy-bar skill found at ${dest}; refusing to overwrite. Re-run with --no-skill or move the existing skill first.`,
      );
    }
  }
}

export function installSkill({ home = homedir(), sourcePath = SOURCE_SKILL } = {}) {
  checkSkillConflict(home);
  const dest = targetSkillPath(home);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, readFileSync(sourcePath, 'utf8'), 'utf8');
  return dest;
}

export function installStatsSkill({ home = homedir(), sourcePath = SOURCE_STATS_SKILL } = {}) {
  if (!existsSync(sourcePath)) {
    return { path: null, installed: false, warning: null };
  }
  const dest = targetStatsSkillPath(home);
  if (existsSync(dest)) {
    const existing = readFileSync(dest, 'utf8');
    if (!existing.includes(SKILL_MARKER)) {
      return {
        path: null,
        installed: false,
        warning: `Skipped installing /stats skill at ${dest} because an unrelated stats skill already exists there ("/agy-bar stats" and "!stats" still work).`,
      };
    }
  }
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, readFileSync(sourcePath, 'utf8'), 'utf8');
  return { path: dest, installed: true, warning: null };
}

export function uninstallStatsSkill({ home = homedir() } = {}) {
  const dest = targetStatsSkillPath(home);
  if (!existsSync(dest)) return { removed: false, reason: 'not-found' };
  const content = readFileSync(dest, 'utf8');
  if (!content.includes(SKILL_MARKER)) {
    return { removed: false, reason: 'unmanaged' };
  }
  rmSync(dirname(dest), { recursive: true, force: true });
  return { removed: true, path: dest };
}

export function installSwapSkill({ home = homedir(), sourcePath = SOURCE_SWAP_SKILL } = {}) {
  if (!existsSync(sourcePath)) {
    return { path: null, installed: false, warning: null };
  }
  const dest = targetSwapSkillPath(home);
  if (existsSync(dest)) {
    const existing = readFileSync(dest, 'utf8');
    if (!existing.includes(SKILL_MARKER)) {
      return {
        path: null,
        installed: false,
        warning: `Skipped installing /swap skill at ${dest} because an unrelated swap skill already exists there ("/agy-bar swap" and "!swap" still work).`,
      };
    }
  }
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, readFileSync(sourcePath, 'utf8'), 'utf8');
  return { path: dest, installed: true, warning: null };
}

export function uninstallSwapSkill({ home = homedir() } = {}) {
  const dest = targetSwapSkillPath(home);
  if (!existsSync(dest)) return { removed: false, reason: 'not-found' };
  const content = readFileSync(dest, 'utf8');
  if (!content.includes(SKILL_MARKER)) {
    return { removed: false, reason: 'unmanaged' };
  }
  rmSync(dirname(dest), { recursive: true, force: true });
  return { removed: true, path: dest };
}

export function uninstallSkill({ home = homedir() } = {}) {
  const dest = targetSkillPath(home);
  let removedMain = false;
  let reason = 'not-found';
  if (existsSync(dest)) {
    const content = readFileSync(dest, 'utf8');
    if (!content.includes(SKILL_MARKER)) {
      reason = 'unmanaged';
    } else {
      rmSync(dirname(dest), { recursive: true, force: true });
      removedMain = true;
    }
  }
  const statsRes = uninstallStatsSkill({ home });
  const swapRes = uninstallSwapSkill({ home });
  if (!removedMain && !statsRes.removed && !swapRes.removed) {
    return { removed: false, reason, statsRemoved: false, swapRemoved: false };
  }
  return {
    removed: true,
    path: removedMain ? dest : null,
    statsRemoved: Boolean(statsRes.removed),
    statsPath: statsRes.removed ? statsRes.path : null,
    swapRemoved: Boolean(swapRes.removed),
    swapPath: swapRes.removed ? swapRes.path : null,
  };
}
