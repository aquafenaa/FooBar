import { Snowflake } from 'discord.js';

import { getSimilarSkills, getUnembeddedSkills, setSkillEmbedding } from '../data';
import { SkillTable } from '../types/schema';
import { getEmbedding, getEmbeddings } from './chatbot';
import { getSkillSources, getSkills } from './context';

const SKILL_MIN_SIMILARITY = 0.2; // how similar a skill's text must be to what's being answered for it to be given
const MAX_SKILL_EMBED_LENGTH = 8000; // characters of a skill's text embedded, well within the embedding model's limit
const SKILL_EMBEDDING_BATCH_SIZE = 100; // skills per call to the embedding model

const embeddableText = (skill: SkillTable) => skill.text.substring(0, MAX_SKILL_EMBED_LENGTH);

/**
 * Embeds a skill that was just created or edited, so it can be found right away. Not awaited by its callers:
 * if it fails, the skill stays unembedded until the next startup embeds it
 */
async function embedSkill(skill: SkillTable): Promise<void> {
  try {
    setSkillEmbedding(skill, await getEmbedding(embeddableText(skill)));
  } catch (error: any) {
    console.error(`Embedding skill "${skill.name}" failed: ${error?.message ?? error}`);
  }
}

// every skill without an embedding (new from an older database, or whose embedding call failed), run on startup
async function embedMissingSkills(): Promise<void> {
  const skills = getUnembeddedSkills();
  for (let i = 0; i < skills.length; i += SKILL_EMBEDDING_BATCH_SIZE) {
    const batch = skills.slice(i, i + SKILL_EMBEDDING_BATCH_SIZE);
    try {
      const embeddings = await getEmbeddings(batch.map(embeddableText));
      batch.forEach((skill, j) => setSkillEmbedding(skill, embeddings[j]));
    } catch (error: any) {
      console.error(`Embedding skills failed: ${error?.message ?? error}`);
    }
  }
  if (skills.length > 0) console.log(`Embedded ${skills.length} skill${skills.length === 1 ? '' : 's'}`);
}

/**
 * The server's skills whose text is at least SKILL_MIN_SIMILARITY similar to the prompt, most similar first.
 * Only the ones getSkills would give, so a skill shadowed by another of the same name never shows up. None without an embedding
 */
function getRelevantSkills(server_id: Snowflake, promptEmbedding: number[] | undefined): SkillTable[] {
  if (!promptEmbedding) return [];

  const visible = new Set(getSkills(server_id).map((skill) => `${skill.source_id}\n${skill.name.toLowerCase()}`));
  return getSimilarSkills(promptEmbedding, getSkillSources(server_id), SKILL_MIN_SIMILARITY)
    .filter((skill) => visible.has(`${skill.source_id}\n${skill.name.toLowerCase()}`));
}

export { SKILL_MIN_SIMILARITY, embedSkill, embedMissingSkills, getRelevantSkills };
