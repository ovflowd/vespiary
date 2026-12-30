# Coder template: Vespiary in a Docker container on the Coder host. See README.md next to this file.

terraform {
  required_version = ">= 1.9"
  required_providers {
    coder = {
      source  = "coder/coder"
      version = ">= 2.20.0, < 3.0.0"
    }
    docker = {
      source  = "kreuzwerker/docker"
      version = ">= 4.7.0, < 5.0.0"
    }
  }
}

variable "docker_socket" {
  type        = string
  default     = ""
  description = "Docker socket URI of the host the workspaces run on. Empty: the provisioner's default."
}

variable "image" {
  type        = string
  default     = "ghcr.io/ovflowd/vespiary:latest"
  description = "The Vespiary image. Pin a version, or an image you built with the agent CLIs baked in."
}

variable "apparmor_profile" {
  type        = string
  default     = "vespiary-container"
  description = "AppArmor profile loaded on the Docker host. See the Docker deployment guide."
}

provider "docker" {
  host = var.docker_socket != "" ? var.docker_socket : null
}

data "coder_provisioner" "me" {}
data "coder_workspace" "me" {}
data "coder_workspace_owner" "me" {}

data "coder_parameter" "orchestrator" {
  name         = "orchestrator"
  display_name = "Orchestrator provider"
  description  = "The agent that coordinates the work. Seeded on the first start only; change it later with `vespiary orchestrator use`."
  type         = "string"
  default      = "claude"
  mutable      = false
  option {
    name  = "Claude Code"
    value = "claude"
  }
  option {
    name  = "Codex"
    value = "codex"
  }
  option {
    name  = "OpenCode"
    value = "opencode"
  }
  option {
    name  = "Grok"
    value = "grok"
  }
  option {
    name  = "Perplexity (through OpenCode)"
    value = "perplexity"
  }
}

data "coder_parameter" "orchestrator_model" {
  name         = "orchestrator_model"
  display_name = "Orchestrator model (optional)"
  description  = "Empty: the provider's default. Perplexity orchestrates only with an Agent API model, such as anthropic/claude-sonnet-5. Seeded on the first start only."
  type         = "string"
  default      = ""
  mutable      = false
}

data "coder_parameter" "swarm" {
  name         = "swarm"
  display_name = "Swarm provider"
  description  = "The agent that runs queued jobs. Seeded on the first start only; change it later with `vespiary swarm use`."
  type         = "string"
  default      = "codex"
  mutable      = false
  option {
    name  = "Codex"
    value = "codex"
  }
  option {
    name  = "Claude Code"
    value = "claude"
  }
  option {
    name  = "OpenCode"
    value = "opencode"
  }
  option {
    name  = "Grok"
    value = "grok"
  }
  option {
    name  = "Perplexity (through OpenCode)"
    value = "perplexity"
  }
}

data "coder_parameter" "swarm_model" {
  name         = "swarm_model"
  display_name = "Swarm model (optional)"
  description  = "Empty: the provider's default. Seeded on the first start only."
  type         = "string"
  default      = ""
  mutable      = false
}

data "coder_parameter" "max_jobs" {
  name         = "max_jobs"
  display_name = "Jobs at once"
  description  = "Seeded on the first start only; change it later with `vespiary swarm max-jobs`."
  type         = "number"
  default      = 3
  mutable      = false
  validation {
    min = 1
    max = 32
  }
}

data "coder_parameter" "accept_terms" {
  name         = "accept_terms"
  display_name = "Accept integration terms"
  description  = "I have read and will follow the terms and usage policies for the selected providers, chat services and runners and am responsible for their use. Review https://github.com/ovflowd/vespiary/blob/main/docs/legal.md before enabling."
  type         = "bool"
  default      = false
  mutable      = true
}

data "coder_parameter" "orchestrator_mode" {
  name         = "orchestrator_mode"
  display_name = "Orchestrator mode"
  description  = "Seeded on the first start only; change it later with `vespiary config set orchestrator.mode`."
  type         = "string"
  default      = "tmux"
  mutable      = false
  option {
    name  = "tmux (long-lived, interactive)"
    value = "tmux"
  }
  option {
    name  = "Headless (one turn per wake)"
    value = "headless"
  }
}

data "coder_parameter" "owner" {
  name         = "owner"
  display_name = "Owner name (optional)"
  description  = "You, as Vespiary's owner. Empty: your Coder name. Link your chat accounts later with `vespiary people link-code`. Seeded on the first start only."
  type         = "string"
  default      = ""
  mutable      = false
  validation {
    regex = "^[^\\r\\n]{0,64}$"
    error = "One line, up to 64 characters."
  }
}

data "coder_parameter" "public_url" {
  name         = "public_url"
  display_name = "Dashboard URL (optional)"
  description  = "Where you open the dashboard, such as the Vespiary button's https://dashboard--main--<workspace>--<you>.<wildcard-domain>. Passkeys then work there, and no longer on a localhost port forward. Seeded on the first start only."
  type         = "string"
  default      = ""
  mutable      = false
  validation {
    regex = "^(https?://[^/\\s]+)?$"
    error = "An http(s) URL with no path, or leave it empty."
  }
}

data "coder_parameter" "primary_url" {
  name         = "primary_url"
  display_name = "Address of your primary (optional)"
  description  = "Makes this workspace a node of the Vespiary you already run: its https:// address, which the workspace must be able to open. Needs a join code. The orchestrator, owner, dashboard URL, projects and chat channels you give here are then not used: that Vespiary has its own. It also picks each job's provider and model, so of the swarm settings only the jobs at once count. Used on the first start only."
  type         = "string"
  default      = ""
  mutable      = false
  validation {
    regex = "^(https://\\S+)?$"
    error = "An https:// URL, or leave it empty."
  }
}

data "coder_parameter" "projects" {
  name         = "projects"
  display_name = "Projects (optional)"
  description  = "name=git-url[@branch], separated by spaces, for example web=https://github.com/me/web.git api=git@github.com:me/api.git@main. Seeded on the first start only; add more later with `vespiary projects add`."
  type         = "string"
  default      = ""
  mutable      = false
  validation {
    regex = "^\\s*([a-z0-9][a-z0-9._-]{0,62}=\\S+\\s*)*$"
    error = "Use name=git-url entries separated by spaces, or leave it empty."
  }
}

data "coder_parameter" "whatsapp" {
  name         = "whatsapp"
  display_name = "WhatsApp channel"
  description  = "Adds a WhatsApp channel; pair it in the terminal with `vespiary messaging pair whatsapp`."
  type         = "bool"
  default      = "false"
  mutable      = true
}

data "coder_parameter" "chat_groups" {
  name         = "chat_groups"
  display_name = "Chat groups (optional)"
  description  = "platform=id, separated by spaces: the group or channel each chat channel added in the same build posts in, for example telegram=-1001234567890 slack=C0123456789."
  type         = "string"
  default      = ""
  mutable      = true
  validation {
    regex = "^\\s*((whatsapp|telegram|discord|slack)=\\S+\\s*)*$"
    error = "Use platform=id entries (whatsapp, telegram, discord or slack) separated by spaces."
  }
}

data "coder_parameter" "claude_auth" {
  name         = "claude_auth"
  display_name = "Claude Code credential kind"
  description  = "What the Claude Code credential below is."
  type         = "string"
  default      = "oauth"
  mutable      = true
  option {
    name  = "OAuth token from `claude setup-token` (a Claude subscription)"
    value = "oauth"
  }
  option {
    name  = "Anthropic API key"
    value = "api-key"
  }
}

# The credentials are ephemeral: they reach `vespiary init` once, through the agent's environment, and the next build
# starts without them. Vespiary keeps them encrypted in its store.
data "coder_parameter" "claude_credential" {
  name         = "claude_credential"
  display_name = "Claude Code credential (optional)"
  description  = "Adds a claude account. Used for this build only."
  type         = "string"
  default      = ""
  mutable      = true
  ephemeral    = true
}

data "coder_parameter" "openai_api_key" {
  name         = "openai_api_key"
  display_name = "OpenAI API key (optional)"
  description  = "Adds a codex account. Used for this build only."
  type         = "string"
  default      = ""
  mutable      = true
  ephemeral    = true
}

data "coder_parameter" "xai_api_key" {
  name         = "xai_api_key"
  display_name = "xAI API key (optional)"
  description  = "Adds a grok account. Used for this build only."
  type         = "string"
  default      = ""
  mutable      = true
  ephemeral    = true
}

data "coder_parameter" "perplexity_api_key" {
  name         = "perplexity_api_key"
  display_name = "Perplexity API key (optional)"
  description  = "Adds a perplexity account. Used for this build only."
  type         = "string"
  default      = ""
  mutable      = true
  ephemeral    = true
}

data "coder_parameter" "join_code" {
  name         = "join_code"
  display_name = "Join code (optional)"
  description  = "The VESPIARY_JOIN_CODE that `vespiary nodes add` prints on your primary. It joins one workspace, within 24 hours. Used for this build only."
  type         = "string"
  default      = ""
  mutable      = true
  ephemeral    = true
}

data "coder_parameter" "telegram_bot_token" {
  name         = "telegram_bot_token"
  display_name = "Telegram bot token (optional)"
  description  = "Adds a Telegram channel. Used for this build only."
  type         = "string"
  default      = ""
  mutable      = true
  ephemeral    = true
}

data "coder_parameter" "discord_bot_token" {
  name         = "discord_bot_token"
  display_name = "Discord bot token (optional)"
  description  = "Adds a Discord channel. Used for this build only."
  type         = "string"
  default      = ""
  mutable      = true
  ephemeral    = true
}

data "coder_parameter" "slack_bot_token" {
  name         = "slack_bot_token"
  display_name = "Slack bot token (optional)"
  description  = "xoxb-..., with the app token below: adds a Slack channel. Used for this build only."
  type         = "string"
  default      = ""
  mutable      = true
  ephemeral    = true
}

data "coder_parameter" "slack_app_token" {
  name         = "slack_app_token"
  display_name = "Slack app token (optional)"
  description  = "xapp-..., for Socket Mode, with the bot token above. Used for this build only."
  type         = "string"
  default      = ""
  mutable      = true
  ephemeral    = true
}

locals {
  # Names are for people; the volume is keyed by the workspace id, so a renamed workspace keeps its data and a new
  # one with an old name never mounts someone else's.
  name = "coder-${data.coder_workspace_owner.me.name}-${lower(data.coder_workspace.me.name)}"
  labels = {
    "coder.owner"          = data.coder_workspace_owner.me.name
    "coder.owner_id"       = data.coder_workspace_owner.me.id
    "coder.workspace_name" = data.coder_workspace.me.name
    "coder.workspace_id"   = data.coder_workspace.me.id
  }
  # A node of another Vespiary runs no orchestrator. Its swarm settings are its own: how many jobs it runs, for one.
  joins = data.coder_parameter.primary_url.value != ""
  # The settings init has no flag for. The seed fills only empty settings, so changes made later in the dashboard or the
  # CLI survive every start.
  bootstrap = yamlencode({
    seed = {
      settings = { for section, values in {
        providers = {
          perplexity = {
            enabled = contains([data.coder_parameter.orchestrator.value, data.coder_parameter.swarm.value], "perplexity")
          }
        }
        orchestrator = {
          provider = data.coder_parameter.orchestrator.value
          model    = data.coder_parameter.orchestrator_model.value == "" ? null : data.coder_parameter.orchestrator_model.value
          mode     = data.coder_parameter.orchestrator_mode.value
        }
        swarm = {
          provider          = data.coder_parameter.swarm.value
          model             = data.coder_parameter.swarm_model.value == "" ? null : data.coder_parameter.swarm_model.value
          maxConcurrentJobs = tonumber(data.coder_parameter.max_jobs.value)
        }
      } : section => values if section != "orchestrator" || !local.joins }
    }
  })
  # Plain values go on init's command line; credentials only as env: references to the agent's environment.
  credentials = {
    VESPIARY_INIT_JOIN_CODE  = data.coder_parameter.join_code.value
    VESPIARY_INIT_CLAUDE     = data.coder_parameter.claude_credential.value
    VESPIARY_INIT_OPENAI     = data.coder_parameter.openai_api_key.value
    VESPIARY_INIT_XAI        = data.coder_parameter.xai_api_key.value
    VESPIARY_INIT_PERPLEXITY = data.coder_parameter.perplexity_api_key.value
    VESPIARY_INIT_TELEGRAM   = data.coder_parameter.telegram_bot_token.value
    VESPIARY_INIT_DISCORD    = data.coder_parameter.discord_bot_token.value
    VESPIARY_INIT_SLACK_BOT  = data.coder_parameter.slack_bot_token.value
    VESPIARY_INIT_SLACK_APP  = data.coder_parameter.slack_app_token.value
  }
  given_credentials = { for name, value in local.credentials : name => value if value != "" }
  first_start_flags = local.joins ? ["--join", data.coder_parameter.primary_url.value, "--token", "env:VESPIARY_INIT_JOIN_CODE"] : concat(
    ["--owner", coalesce(data.coder_parameter.owner.value, data.coder_workspace_owner.me.full_name, data.coder_workspace_owner.me.name)],
    data.coder_parameter.public_url.value == "" ? [] : ["--public-url", data.coder_parameter.public_url.value],
    flatten([for project in split(" ", replace(data.coder_parameter.projects.value, "/\\s+/", " ")) : ["--project", project] if project != ""]),
  )
  # A node has no chat channels, and with one here init would ask for its terms.
  chat_flags = local.joins ? [] : concat(
    data.coder_parameter.whatsapp.value == "true" ? ["--whatsapp"] : [],
    flatten([for group in split(" ", replace(data.coder_parameter.chat_groups.value, "/\\s+/", " ")) : ["--group", group] if group != ""]),
  )
  credential_flags = concat(
    data.coder_parameter.accept_terms.value == "true" ? ["--accept-terms"] : [],
    data.coder_parameter.claude_credential.value == "" ? [] : ["--account", "claude${data.coder_parameter.claude_auth.value == "oauth" ? ":oauth" : ""}=env:VESPIARY_INIT_CLAUDE"],
    data.coder_parameter.openai_api_key.value == "" ? [] : ["--account", "codex=env:VESPIARY_INIT_OPENAI"],
    data.coder_parameter.xai_api_key.value == "" ? [] : ["--account", "grok=env:VESPIARY_INIT_XAI"],
    data.coder_parameter.perplexity_api_key.value == "" ? [] : ["--account", "perplexity=env:VESPIARY_INIT_PERPLEXITY"],
    data.coder_parameter.telegram_bot_token.value == "" || local.joins ? [] : ["--telegram-token", "env:VESPIARY_INIT_TELEGRAM"],
    data.coder_parameter.discord_bot_token.value == "" || local.joins ? [] : ["--discord-token", "env:VESPIARY_INIT_DISCORD"],
    data.coder_parameter.slack_bot_token.value == "" || local.joins ? [] : ["--slack-bot-token", "env:VESPIARY_INIT_SLACK_BOT", "--slack-app-token", "env:VESPIARY_INIT_SLACK_APP"],
  )
  first_start_args = join(" ", [for arg in local.first_start_flags : format("'%s'", replace(arg, "'", "'\\''"))])
  init_args        = join(" ", [for arg in concat(local.chat_flags, local.credential_flags) : format("'%s'", replace(arg, "'", "'\\''"))])
}

resource "coder_agent" "main" {
  arch = data.coder_provisioner.me.arch
  os   = "linux"
  dir  = "/var/lib/vespiary"
  # The agent's token gives neither the owner's Git SSH key nor the tokens of Git hosts linked in Coder
  # (docs/deployment/coder.md#git-keys-in-coder).
  api_key_scope = "no_user_data"
  # Coder's own command asks for that key first and gives up without it, before it tries one of the person's.
  env = {
    GIT_SSH_COMMAND = "ssh"
  }
  lifecycle {
    precondition {
      condition     = (data.coder_parameter.slack_bot_token.value == "") == (data.coder_parameter.slack_app_token.value == "")
      error_message = "Slack needs both the bot token and the app token."
    }
    precondition {
      condition     = data.coder_parameter.join_code.value == "" || local.joins
      error_message = "A join code needs the address of your primary."
    }
  }

  metadata {
    display_name = "CPU"
    key          = "0_cpu"
    script       = "coder stat cpu"
    interval     = 10
    timeout      = 1
  }
  metadata {
    display_name = "Memory"
    key          = "1_mem"
    script       = "coder stat mem"
    interval     = 10
    timeout      = 1
  }
  metadata {
    display_name = "Data volume"
    key          = "2_disk"
    script       = "coder stat disk --path /var/lib/vespiary"
    interval     = 60
    timeout      = 1
  }
}

resource "coder_env" "credentials" {
  for_each = local.given_credentials
  agent_id = coder_agent.main.id
  name     = each.key
  value    = each.value
}

# init runs on every start: the owner, dashboard URL and projects, or the primary to join, go in on the first one only,
# what the seed holds fills only what is missing, and chat channels and credentials given in this build are added.
# The daemon then runs in the background under a small restart loop, because the container's main process is the Coder
# agent, not Vespiary. It starts without the credentials in its environment, so its agents don't inherit them. See
# docs/deployment/coder.md#docker-template. Git asks nobody at Coder: neither the owner's key nor linked accounts come
# into this workspace.
# Before it joins: a release whose `nodes add` has no --script knows no join codes, and would keep this one as the
# node's token.
resource "coder_script" "vespiary" {
  agent_id           = coder_agent.main.id
  display_name       = "Vespiary"
  icon               = "/icon/terminal.svg"
  run_on_start       = true
  start_blocks_login = false
  script             = <<-EOT
    set -eu%{if local.joins}
    if [ ! -e /var/lib/vespiary/config.yaml ]; then
      vespiary nodes add --help | grep -q -e --script || {
        echo 'This release of Vespiary is too old to join with a code: use a newer one' >&2
        exit 1
      }
    elif [ -n "$${VESPIARY_INIT_JOIN_CODE:-}" ]; then
      echo 'This workspace already has a Vespiary, so this start does not use the join code. To join again, run `vespiary init --join <address> --code -` in the terminal, then restart the workspace.'
    fi%{endif}
    seed=$(mktemp)
    echo '${base64encode(local.bootstrap)}' | base64 -d >"$seed"
    set --
    [ -e /var/lib/vespiary/config.yaml ] || set -- ${local.first_start_args}
    vespiary init --config "$seed" --non-interactive "$@" ${local.init_args}
    rm -f "$seed"
    mkdir -p /var/lib/vespiary/logs
    nohup env -u CODER_AGENT_TOKEN -u GIT_ASKPASS -u GIT_SSH_COMMAND ${join(" ", [for name in keys(local.credentials) : "-u ${name}"])} sh -c 'while :; do vespiary daemon; sleep 5; done' >>/var/lib/vespiary/logs/daemon.log 2>&1 &
    echo "Vespiary is starting.${local.joins ? "" : " Get the setup code with: vespiary setup-code"}"
  EOT
}

resource "coder_app" "dashboard" {
  agent_id     = coder_agent.main.id
  slug         = "dashboard"
  display_name = "Vespiary"
  icon         = "/emojis/1f41d.png"
  url          = "http://localhost:7700"
  subdomain    = true
  share        = "owner"
  healthcheck {
    url       = "http://localhost:7700/healthz"
    interval  = 10
    threshold = 6
  }
}

resource "docker_volume" "data" {
  name = "coder-${data.coder_workspace.me.id}-data"
  lifecycle {
    ignore_changes = all
  }
  dynamic "labels" {
    for_each = local.labels
    content {
      label = labels.key
      value = labels.value
    }
  }
}

resource "docker_container" "workspace" {
  count    = data.coder_workspace.me.start_count
  image    = var.image
  name     = local.name
  hostname = lower(data.coder_workspace.me.name)
  # tini stays PID 1 so jobs and agents get reaped; the Coder agent replaces `vespiary daemon` as the main process.
  # Its debug server is off, since nothing here needs it.
  entrypoint = ["/usr/bin/tini", "--", "sh", "-c", replace(coder_agent.main.init_script, "/localhost|127\\.0\\.0\\.1/", "host.docker.internal")]
  env        = ["CODER_AGENT_TOKEN=${coder_agent.main.token}", "CODER_AGENT_DEBUG_ADDRESS="]
  user       = "10001:10001"
  capabilities {
    drop = ["ALL"]
  }
  security_opts = [
    "no-new-privileges:true",
    "seccomp=${jsonencode(jsondecode(file("${path.module}/vespiary-seccomp.json")))}",
    "apparmor=${var.apparmor_profile}",
  ]
  host {
    host = "host.docker.internal"
    ip   = "host-gateway"
  }
  volumes {
    container_path = "/var/lib/vespiary"
    volume_name    = docker_volume.data.name
  }
  dynamic "labels" {
    for_each = local.labels
    content {
      label = labels.key
      value = labels.value
    }
  }
}
