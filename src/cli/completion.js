/** @import { Command } from 'commander' */

export const SHELLS = /** @type {const} */ (["bash", "zsh", "fish"]);

/**
 * @typedef {object} Node
 * @property {string} path         space-separated command path ('' for the root)
 * @property {string[]} commands   subcommand names and aliases
 * @property {string[]} options    long and short flags
 */

/**
 * Flattens the visible command tree (hidden internal commands are left out).
 * @param {Command} program
 * @returns {Node[]}
 */
export function commandTree(program) {
  /** @type {Node[]} */
  const nodes = [];
  /**
   * @param {Command} command
   * @param {string} path
   */
  const walk = (command, path) => {
    const visible = command.commands.filter((child) => !(/** @type {any} */ (child)._hidden));
    nodes.push({
      path,
      commands: visible.flatMap((child) => [child.name(), ...child.aliases()]),
      options: [
        ...command.options.flatMap((option) => [option.long, option.short].filter((flag) => typeof flag === "string")),
        "--help",
      ],
    });
    for (const child of visible) walk(child, path ? `${path} ${child.name()}` : child.name());
  };
  walk(program, "");
  return /** @type {Node[]} */ (nodes);
}

/** @param {string} value */
const shellWord = (value) => `'${value.replace(/'/g, "'\\''")}'`;

/**
 * @param {Node[]} nodes
 * @param {string} name
 */
function bashScript(nodes, name) {
  const fn = `_${name.replace(/\W/g, "_")}`;
  /** @param {Node} node  keys carry the program name, since bash rejects an empty array subscript */
  const key = (node) => shellWord(node.path ? `${name} ${node.path}` : name);
  const subs = nodes.map((node) => `  [${key(node)}]=${shellWord(node.commands.join(" "))}`).join("\n");
  const opts = nodes.map((node) => `  [${key(node)}]=${shellWord(node.options.join(" "))}`).join("\n");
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
}

/**
 * zsh runs the bash function through bashcompinit, which keeps one source of truth for the tree.
 * @param {Node[]} nodes
 * @param {string} name
 */
function zshScript(nodes, name) {
  return `#compdef ${name}
# ${name} zsh completion. Install: ${name} install completion zsh > "\${fpath[1]}/_${name}" (or source it from ~/.zshrc)
autoload -U +X bashcompinit && bashcompinit
${bashScript(nodes, name).split("\n").slice(1).join("\n")}`;
}

/**
 * @param {Node[]} nodes
 * @param {string} name
 */
function fishScript(nodes, name) {
  const lines = [
    `# ${name} fish completion. Install: ${name} install completion fish > ~/.config/fish/completions/${name}.fish`,
  ];
  lines.push(`complete -c ${name} -f`);
  for (const node of nodes) {
    const parts = node.path ? node.path.split(" ") : [];
    const condition = parts.length
      ? parts.map((part) => `__fish_seen_subcommand_from ${part}`).join("; and ")
      : "__fish_use_subcommand";
    const leaf = node.commands.length === 0;
    for (const command of node.commands) {
      lines.push(
        `complete -c ${name} -n ${shellWord(parts.length ? `${condition}; and not __fish_seen_subcommand_from ${node.commands.join(" ")}` : condition)} -a ${shellWord(command)}`,
      );
    }
    if (!leaf && parts.length === 0) continue;
    for (const option of node.options) {
      const flag = option.startsWith("--") ? `-l ${option.slice(2)}` : `-s ${option.slice(1)}`;
      lines.push(`complete -c ${name} -n ${shellWord(condition)} ${flag}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * @param {Command} program
 * @param {typeof SHELLS[number]} shell
 */
export function completionScript(program, shell) {
  const nodes = commandTree(program);
  const name = program.name();
  if (shell === "bash") return bashScript(nodes, name);
  if (shell === "zsh") return zshScript(nodes, name);
  return fishScript(nodes, name);
}
