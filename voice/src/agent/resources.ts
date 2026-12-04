import { isUtf8 } from 'node:buffer';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load as loadYaml } from 'js-yaml';
import type { VoiceConfig } from '../config.js';

const MAX_FILE = 32 * 1024;
const MAX_SKILLS = 64;

interface VoiceSkill {
  name: string;
  description: string;
  instructions: string;
  directory: string;
}

export interface VoiceResources {
  instructions?: string;
  skills: ReadonlyMap<string, VoiceSkill>;
}

async function textFile(filename: string): Promise<string> {
  const info = await stat(filename);
  if (!info.isFile() || info.size > MAX_FILE) throw new Error('Voice agent resource is invalid or too large');
  const data = await readFile(filename);
  if (data.length > MAX_FILE || !isUtf8(data)) throw new Error('Voice agent resource is not valid UTF-8');
  return data.toString('utf8');
}

function within(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

export async function loadVoiceResources(config: VoiceConfig): Promise<VoiceResources> {
  const root = await realpath(config.agentDir ?? fileURLToPath(new URL('../../agent/', import.meta.url)));
  const agentsFile = await realpath(path.join(root, 'AGENTS.md'));
  if (!within(root, agentsFile)) throw new Error('Voice agent instructions are outside the configured agent directory');
  const instructions = await textFile(agentsFile);
  const skills = new Map<string, VoiceSkill>();
  const skillsPath = path.join(root, 'skills');
  let entries;
  try { entries = await readdir(skillsPath, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { instructions, skills };
    throw error;
  }
  if (entries.length > MAX_SKILLS) throw new Error('Too many voice skills');
  for (const entry of entries) {
    if (entry.isSymbolicLink()) throw new Error('Voice skill directories cannot be symbolic links');
    if (!entry.isDirectory()) continue;
    const directory = await realpath(path.join(skillsPath, entry.name));
    if (!within(root, directory)) throw new Error('Voice skill is outside the configured agent directory');
    const filename = await realpath(path.join(directory, 'SKILL.md'));
    if (!within(directory, filename)) throw new Error('Voice skill instructions are outside the skill directory');
    const content = await textFile(filename);
    const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
    if (!match) throw new Error(`Invalid skill frontmatter: ${entry.name}`);
    const metadata: unknown = loadYaml(match[1] ?? '');
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error(`Invalid skill metadata: ${entry.name}`);
    const { name, description } = metadata as Record<string, unknown>;
    if (name !== entry.name || typeof name !== 'string' || !/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(name)
      || typeof description !== 'string' || !description.trim() || description.length > 1024) {
      throw new Error(`Invalid skill name or description: ${entry.name}`);
    }
    const body = content.slice(match[0].length).trim();
    if (!body) throw new Error(`Empty skill instructions: ${entry.name}`);
    skills.set(name, { name, description: description.trim(), instructions: body, directory });
  }
  return { instructions, skills };
}

export async function readVoiceSkillReference(resources: VoiceResources, name: string, relativePath: string): Promise<string> {
  const skill = resources.skills.get(name);
  if (!skill) throw new Error('Voice skill not found');
  const segments = relativePath.split(/[\\/]/);
  if (segments.length < 2 || segments[0] !== 'references' || segments.some(part => !part || part === '.' || part === '..')
    || !/\.(md|txt|json|ya?ml)$/i.test(segments.at(-1) ?? '')) {
    throw new Error('Voice skill reference must be a text file inside references');
  }
  const references = await realpath(path.join(skill.directory, 'references'));
  if (!within(skill.directory, references)) throw new Error('Voice skill references are outside the skill directory');
  const filename = await realpath(path.join(skill.directory, ...segments));
  if (!within(references, filename)) throw new Error('Voice skill reference is outside the references directory');
  return textFile(filename);
}

export class VoiceSkillSession {
  private readonly activated = new Set<string>();
  private readonly resources: VoiceResources;

  constructor(resources: VoiceResources) {
    this.resources = resources;
  }

  async execute(name: 'load_skill' | 'read_skill_reference', args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (typeof args.name !== 'string') throw new Error('Invalid voice skill name');
    const skill = this.resources.skills.get(args.name);
    if (!skill) throw new Error('Voice skill not found');
    let response: Record<string, unknown>;
    if (name === 'load_skill') {
      response = { status: 'completed', name: skill.name, instructions: skill.instructions };
    } else {
      if (!this.activated.has(args.name) || typeof args.path !== 'string') {
        throw new Error('Voice skill must be activated before reading its reference');
      }
      response = { status: 'completed', name: args.name, content: await readVoiceSkillReference(this.resources, args.name, args.path) };
    }
    if (Buffer.byteLength(JSON.stringify(response)) > 16_384) throw new Error('Voice skill response is too large');
    if (name === 'load_skill') this.activated.add(args.name);
    return response;
  }
}
