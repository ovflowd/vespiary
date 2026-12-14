/** @import { Command } from 'commander' */
/** @import { SHELLS } from './constants.mjs' */
/** @import { CommandNode } from './types.d.ts' */

/**
 * Flattens the visible command tree (hidden internal commands are left out).
 *
 * @param {Command} program - The root command
 * @returns {CommandNode[]} Every visible command with its subcommands and flags
 */
export const commandTree = program => {
  /** @type {CommandNode[]} */
  const nodes = [];

  /**
   * Adds a command and, recursively, its visible subcommands.
   *
   * @param {Command} command - The command
   * @param {string} path - Its space-separated path
   * @returns {void}
   */
  const walk = (command, path) => {
    const visible = command.commands.filter(
      child => !(/** @type {any} */ (child)._hidden)
    );
    nodes.push({
      path,
      commands: visible.flatMap(child => [child.name(), ...child.aliases()]),
      options: [
        ...command.options.flatMap(option =>
          [option.long, option.short].filter(flag => typeof flag === 'string')
        ),
        '--help',
      ],
    });

    for (const child of visible) {
      walk(child, path ? `${path} ${child.name()}` : child.name());
    }
  };
  walk(program, '');

  return nodes;
};

/**
 * A single-quoted shell word.
 *
 * @param {string} value - The text
 * @returns {string} The quoted word
 */
const shellWord = value => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * The bash completion script.
 *
 * @param {CommandNode[]} nodes - The command tree
 * @param {string} name - The program name
 * @returns {string} The script
 */
const bashScript = (nodes, name) => {
  const fn = `_${name.replaceAll(/\W/g, '_')}`;

  /**
   * The array key of a node: it carries the program name, since bash rejects
   * an empty array subscript.
   *
   * @param {CommandNode} node - The command
   * @returns {string} The quoted key
   */
  const key = node => shellWord(node.path ? `${name} ${node.path}` : name);
  const subs = nodes
    .map(node => `  [${key(node)}]=${shellWord(node.commands.join(' '))}`)
    .join('\n');
  const opts = nodes
    .map(node => `  [${key(node)}]=${shellWord(node.options.join(' '))}`)
    .join('\n');

  return `# ${name} bash completion. Install: ${name} install completion bash > ~/.local/share/bash-completion/completions/${name}
declare -gA ${fn}_subs=(
${subs}
)
declare -gA ${fn}_opts=(
${opts}
)
${fn}() {
  local cur="\${COMP_WORDS[COMP_CWORD]}" path=${shellWord(name)} word i
  for ((i = 1; i < COMP_CWORD; i++)); do
    word="\${COMP_WORDS[i]}"
    [[ $word == -* ]] && continue
    local next="$path $word"
    [[ -n "\${${fn}_subs[$next]+set}" ]] && path="$next"
  done
  if [[ $cur == -* ]]; then
    COMPREPLY=($(compgen -W "\${${fn}_opts[$path]}" -- "$cur"))
  elif [[ -n "\${${fn}_subs[$path]}" ]]; then
    COMPREPLY=($(compgen -W "\${${fn}_subs[$path]}" -- "$cur"))
  else
    COMPREPLY=($(compgen -f -- "$cur"))
  fi
}
complete -o default -F ${fn} ${name}
`;
};

/**
 * The zsh completion script: zsh runs the bash function through bashcompinit,
 * which keeps one source of truth for the tree.
 *
 * @param {CommandNode[]} nodes - The command tree
 * @param {string} name - The program name
 * @returns {string} The script
 */
const zshScript = (nodes, name) => `#compdef ${name}
# ${name} zsh completion. Install: ${name} install completion zsh > "\${fpath[1]}/_${name}" (or source it from ~/.zshrc)
autoload -U +X bashcompinit && bashcompinit
${bashScript(nodes, name).split('\n').slice(1).join('\n')}`;

/**
 * The fish completion lines of one command: its subcommands, then its flags
 * (the root's flags only when it has no subcommands).
 *
 * @param {CommandNode} node - The command
 * @param {string} name - The program name
 * @returns {string[]} The `complete` lines
 */
const fishLines = (node, name) => {
  const parts = node.path ? node.path.split(' ') : [];
  const seen = parts
    .map(part => `__fish_seen_subcommand_from ${part}`)
    .join('; and ');
  const condition = parts.length ? seen : '__fish_use_subcommand';
  const subcommandCondition = parts.length
    ? `${condition}; and not __fish_seen_subcommand_from ${node.commands.join(' ')}`
    : condition;
  const lines = node.commands.map(
    command =>
      `complete -c ${name} -n ${shellWord(subcommandCondition)} -a ${shellWord(command)}`
  );

  if (node.commands.length > 0 && parts.length === 0) {
    return lines;
  }

  for (const option of node.options) {
    const flag = option.startsWith('--')
      ? `-l ${option.slice(2)}`
      : `-s ${option.slice(1)}`;

    lines.push(`complete -c ${name} -n ${shellWord(condition)} ${flag}`);
  }

  return lines;
};

/**
 * The fish completion script.
 *
 * @param {CommandNode[]} nodes - The command tree
 * @param {string} name - The program name
 * @returns {string} The script
 */
const fishScript = (nodes, name) => {
  const lines = [
    `# ${name} fish completion. Install: ${name} install completion fish > ~/.config/fish/completions/${name}.fish`,
    `complete -c ${name} -f`,
    ...nodes.flatMap(node => fishLines(node, name)),
  ];

  return `${lines.join('\n')}\n`;
};

/**
 * The completion script of a shell for the whole command tree.
 *
 * @param {Command} program - The root command
 * @param {typeof SHELLS[number]} shell - The shell
 * @returns {string} The script
 */
export const completionScript = (program, shell) => {
  const scripts = { bash: bashScript, zsh: zshScript, fish: fishScript };

  return scripts[shell](commandTree(program), program.name());
};
