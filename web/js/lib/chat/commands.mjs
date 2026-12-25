import { api } from '../api.mjs';
import { readWhenReady } from './messages.mjs';
import { chatCommands, chatGeneration } from './state.mjs';

/** @import { ChatCommand } from '../../types.d.ts' */

/**
 * The commands that complete what the person typed: only while the text is a
 * slash and the start of a command name.
 *
 * @param {string} text - The composer's text
 * @param {ChatCommand[]} commands - The commands they may run
 * @returns {ChatCommand[]} The matching commands, in order
 */
export const matchCommands = (text, commands) => {
  const typed = /^\/([a-z-]*)$/i.exec(text);

  if (!typed) {
    return [];
  }

  const prefix = (typed[1] ?? '').toLowerCase();

  return commands.filter(command => command.name.startsWith(prefix));
};

/**
 * Loads the commands for the composer's suggestions, once.
 *
 * @returns {Promise<void>}
 */
export const loadCommands = async () => {
  const generation = chatGeneration;
  if (chatCommands.value) {
    return;
  }

  try {
    const answer = await readWhenReady(() =>
      api.get('/messaging/web/commands')
    );

    if (generation === chatGeneration) {
      chatCommands.value = answer.commands;
    }
  } catch {
    if (generation === chatGeneration) {
      chatCommands.value = [];
    }
  }
};
