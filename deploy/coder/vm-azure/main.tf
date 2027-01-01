# Coder template: Vespiary on an Azure VM. The VM and its OS disk are recreated on every workspace start; the managed
# disk mounted on /home keeps Vespiary's data, the agents' logins and the repositories. See README.md.

terraform {
  required_version = ">= 1.9"
  required_providers {
    coder = {
      source  = "coder/coder"
      version = ">= 2.20.0, < 3.0.0"
    }
    azurerm = {
      source  = "hashicorp/azurerm"
      version = ">= 4.0.0, < 6.0.0"
    }
    cloudinit = {
      source  = "hashicorp/cloudinit"
      version = ">= 2.3.0, < 3.0.0"
    }
    tls = {
      source  = "hashicorp/tls"
      version = ">= 4.0.0, < 5.0.0"
    }
  }
}

variable "azure_subscription_id" {
  type        = string
  description = "Azure subscription the VMs are created in."
}

variable "vespiary_version" {
  type        = string
  default     = "latest"
  description = "Vespiary release installed on every boot from its GitHub release, checked against its SHA256SUMS: latest, an exact version such as 0.1.0, or main to build the main branch from a clone."
  validation {
    condition     = can(regex("^(latest|main|[0-9]+\\.[0-9]+\\.[0-9]+([-+][0-9A-Za-z.-]+)?)$", var.vespiary_version))
    error_message = "Use latest, main or an exact Vespiary version, such as 0.1.0."
  }
}

variable "runner_version" {
  type        = string
  default     = "2.1.351"
  description = "Claude Code version the remote runner slots run (docs/runners.md), installed on every boot when runner_instances is above 0."
  validation {
    condition     = can(regex("^[0-9]+\\.[0-9]+\\.[0-9]+$", var.runner_version))
    error_message = "Use an exact Claude Code version, such as 2.1.351."
  }
}

variable "node_version" {
  type        = string
  default     = "26.15.1"
  description = "Node.js version installed from nodejs.org on every boot (checked against its SHASUMS256.txt)."
  validation {
    condition     = can(regex("^(26\\.(1[3-9]|[2-9][0-9]|[1-9][0-9]{2,})|2[7-9]\\.[0-9]+|[3-9][0-9]\\.[0-9]+)\\.[0-9]+$", var.node_version))
    error_message = "Use an exact Node.js version, 26.13.0 or later."
  }
}

provider "azurerm" {
  features {}
  subscription_id = var.azure_subscription_id
}

# See https://registry.coder.com/modules/coder/azure-region
module "azure_region" {
  source  = "registry.coder.com/coder/azure-region/coder"
  version = "~> 1.0"
  default = "eastus"
}

data "coder_workspace" "me" {}
data "coder_workspace_owner" "me" {}

data "coder_parameter" "instance_type" {
  name         = "instance_type"
  display_name = "Instance type"
  description  = "Memory matters more than CPU: plan about 2 GiB per job at once, plus 2 GiB for the orchestrator."
  default      = "Standard_D4s_v5"
  icon         = "/icon/azure.png"
  # The VM is recreated on every start and the data disk is kept, so a new size is safe.
  mutable = true
  option {
    name  = "Standard_B4s_v2 (4 vCPU, 16 GiB, burstable)"
    value = "Standard_B4s_v2"
  }
  option {
    name  = "Standard_D4s_v5 (4 vCPU, 16 GiB)"
    value = "Standard_D4s_v5"
  }
  option {
    name  = "Standard_D8s_v5 (8 vCPU, 32 GiB)"
    value = "Standard_D8s_v5"
  }
  option {
    name  = "Standard_D16s_v5 (16 vCPU, 64 GiB)"
    value = "Standard_D16s_v5"
  }
  option {
    name  = "Standard_F16s_v2 (16 vCPU, 32 GiB, compute)"
    value = "Standard_F16s_v2"
  }
  # GPU sizes need GPU quota in the region; pair them with the GPU parameter.
  option {
    name  = "Standard_NC4as_T4_v3 (4 vCPU, 28 GiB, NVIDIA T4)"
    value = "Standard_NC4as_T4_v3"
  }
  option {
    name  = "Standard_NC8as_T4_v3 (8 vCPU, 56 GiB, NVIDIA T4)"
    value = "Standard_NC8as_T4_v3"
  }
  option {
    name  = "Standard_NC24ads_A100_v4 (24 vCPU, 220 GiB, NVIDIA A100)"
    value = "Standard_NC24ads_A100_v4"
  }
}

data "coder_parameter" "gpu" {
  name         = "gpu"
  display_name = "GPU for job containers"
  description  = "With an NC-series size: installs Docker, the NVIDIA driver and container toolkit on every boot (slower starts). Jobs get no Docker access from this: give the agent user its own rootless Docker (docs/deployment/bare-metal.md#docker-for-jobs), then add the gpu label."
  type         = "bool"
  default      = false
  icon         = "/icon/azure.png"
  mutable      = true
}

data "coder_parameter" "home_size" {
  name         = "home_size"
  display_name = "Data disk size (GiB)"
  description  = "Repositories, worktrees and job logs. It can grow later in Azure, not shrink."
  type         = "number"
  default      = 64
  icon         = "/icon/azure.png"
  mutable      = false
  validation {
    min = 16
    max = 4096
  }
}

data "coder_parameter" "orchestrator" {
  name         = "orchestrator"
  display_name = "Orchestrator provider"
  description  = "Seeded on the first boot only. Change it later with `vespiary orchestrator use`."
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
  description  = "Empty: the provider's default. Perplexity orchestrates only with an Agent API model, such as anthropic/claude-sonnet-5. Seeded on the first boot only."
  type         = "string"
  default      = ""
  mutable      = false
}

data "coder_parameter" "swarm" {
  name         = "swarm"
  display_name = "Swarm provider"
  description  = "Seeded on the first boot only. Change it later with `vespiary swarm use`."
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
  description  = "Empty: the provider's default. Seeded on the first boot only."
  type         = "string"
  default      = ""
  mutable      = false
}

data "coder_parameter" "max_jobs" {
  name         = "max_jobs"
  display_name = "Jobs at once"
  description  = "Seeded on the first boot only. Change it later with `vespiary swarm max-jobs`."
  type         = "number"
  default      = 3
  mutable      = false
  validation {
    min = 1
    max = 64
  }
}

data "coder_parameter" "runner_instances" {
  name         = "runner_instances"
  display_name = "Remote runner slots"
  description  = "claude.ai sessions this VM serves at once, one user each (docs/runners.md). 0 turns remote runners off. A stop or rebuild ends every session: drain first."
  type         = "number"
  default      = 0
  mutable      = true
  validation {
    min = 0
    max = 16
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

data "coder_parameter" "agents" {
  name         = "agents"
  display_name = "Agent CLIs to install"
  description  = "Comma-separated, installed for the vespiary user on every boot: claude, codex, opencode, grok. Perplexity runs through opencode."
  type         = "string"
  default      = "claude,codex"
  mutable      = true
  validation {
    regex = "^((claude|codex|opencode|grok)(,(claude|codex|opencode|grok))*)?$"
    error = "A comma-separated list of claude, codex, opencode and grok."
  }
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

resource "coder_agent" "main" {
  arch = "amd64"
  os   = "linux"
  auth = "azure-instance-identity"
  dir  = "/home/coder"
  # The agent's token gives neither the owner's Git SSH key nor the tokens of Git hosts linked in Coder.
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
    key          = "cpu"
    display_name = "CPU"
    script       = "coder stat cpu"
    interval     = 10
    timeout      = 1
  }
  metadata {
    key          = "memory"
    display_name = "Memory"
    script       = "coder stat mem"
    interval     = 10
    timeout      = 1
  }
  metadata {
    key          = "disk"
    display_name = "Data disk"
    script       = "coder stat disk --path /home"
    interval     = 600
    timeout      = 30
  }
  metadata {
    key          = "vespiary"
    display_name = "Vespiary"
    script       = "systemctl is-active vespiary"
    interval     = 30
    timeout      = 5
  }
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

resource "coder_env" "credentials" {
  for_each = local.given_credentials
  agent_id = coder_agent.main.id
  name     = each.key
  value    = each.value
}

# Credentials given in this build, added once cloud-init has started Vespiary. sudo passes them to init in its
# environment, never on a command line.
resource "coder_script" "credentials" {
  count              = !local.joins && length(local.given_credentials) > 0 ? 1 : 0
  agent_id           = coder_agent.main.id
  display_name       = "Vespiary credentials"
  icon               = "/icon/terminal.svg"
  run_on_start       = true
  start_blocks_login = false
  script             = <<-EOT
    set -eu
    for _ in $(seq 360); do
      curl -fsS -o /dev/null http://localhost:7700/healthz && break
      sleep 5
    done
    sudo --preserve-env=${join(",", keys(local.given_credentials))} -u vespiary -H env VESPIARY_HOME=/home/vespiary \
      /usr/local/bin/vespiary init --non-interactive ${local.credential_args}
  EOT
}

# The same for a workspace that joins a primary. On its first boot cloud-init waits for this script, which has the join
# code, to do the first init. A join that fails leaves Vespiary stopped, never one of its own. A release whose
# `nodes add` has no --script knows no join codes, and would keep this one as the node's token.
resource "coder_script" "join" {
  count              = local.joins ? 1 : 0
  agent_id           = coder_agent.main.id
  display_name       = "Vespiary node"
  icon               = "/icon/terminal.svg"
  run_on_start       = true
  start_blocks_login = false
  script             = <<-EOT
    set -eu
    until [ -e /run/vespiary-join ] || sudo test -e /home/vespiary/config.yaml; do sleep 5; done
    if [ -e /run/vespiary-join ]; then
      /usr/local/bin/vespiary nodes add --help | grep -q -e --script || {
        echo 'This release of Vespiary is too old to join with a code: use a newer one' >&2
        exit 1
      }
      set -- ${local.first_start_args}
    else
      [ -z "$${VESPIARY_INIT_JOIN_CODE:-}" ] || echo 'This workspace already has a Vespiary, so this start does not use the join code. To join again, run `vespiary init --join <address> --code -` in the terminal, then restart the workspace.'
      set --
      until curl -fsS -o /dev/null http://localhost:7700/healthz; do sleep 5; done
    fi
    sudo --preserve-env=${join(",", keys(local.credentials))} -u vespiary -H env VESPIARY_HOME=/home/vespiary \
      /usr/local/bin/vespiary init --non-interactive "$@" ${local.credential_args}
    sudo rm -f /run/vespiary-join
  EOT
}

locals {
  # Keyed by the workspace id: a rename would otherwise replace the resource group, and the data disk with it.
  prefix = "coder-${data.coder_workspace.me.id}"
  tags = {
    Coder_Provisioned = "true"
    Coder_Owner       = data.coder_workspace_owner.me.name
    Coder_Workspace   = data.coder_workspace.me.name
  }
  # A node of another Vespiary runs no orchestrator. Its swarm settings are its own: how many jobs it runs, for one.
  joins = data.coder_parameter.primary_url.value != ""
  # The bootstrap config `vespiary init --config` reads. Its seed fills only empty settings, so changes made later in
  # the dashboard or the CLI survive every reboot. The agent user goes into config.yaml as well as vespiary.service's
  # VESPIARY_AGENT_USER, so a CLI started outside the unit reads it too.
  bootstrap = yamlencode({
    executor = {
      agentUser = "vespiary-agent"
    }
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
  # cloud-init gets only the plain values: Azure shows custom data in the portal, and any process on the VM can read it.
  first_start_args = join(" ", [for arg in local.first_start_flags : format("'%s'", replace(arg, "'", "'\\''"))])
  init_args        = join(" ", [for arg in local.chat_flags : format("'%s'", replace(arg, "'", "'\\''"))])
  credential_args  = join(" ", [for arg in concat(local.credential_flags, local.chat_flags) : format("'%s'", replace(arg, "'", "'\\''"))])
}

data "cloudinit_config" "user_data" {
  gzip          = false
  base64_encode = true
  boundary      = "//"

  part {
    filename     = "cloud-config.yaml"
    content_type = "text/cloud-config"
    content = templatefile("${path.module}/cloud-init/cloud-config.yaml.tftpl", {
      hostname         = lower(data.coder_workspace.me.name)
      init_script      = base64encode(coder_agent.main.init_script)
      node_version     = var.node_version
      vespiary_version = var.vespiary_version
      provenance       = base64gzip(file("${path.module}/cloud-init/release-provenance.mjs"))
      accept_terms     = data.coder_parameter.accept_terms.value == "true" ? "--accept-terms" : ""
      agents           = data.coder_parameter.agents.value
      gpu              = data.coder_parameter.gpu.value
      runner_instances = data.coder_parameter.runner_instances.value
      runner_version   = var.runner_version
      bootstrap        = base64encode(local.bootstrap)
      joins            = local.joins
      first_start_args = local.first_start_args
      init_args        = local.init_args
    })
  }
}

resource "azurerm_resource_group" "main" {
  name     = "${local.prefix}-resources"
  location = module.azure_region.value
  tags     = local.tags
}

resource "azurerm_virtual_network" "main" {
  name                = "network"
  address_space       = ["10.0.0.0/24"]
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  tags                = local.tags
}

resource "azurerm_subnet" "internal" {
  name                 = "internal"
  resource_group_name  = azurerm_resource_group.main.name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = ["10.0.0.0/29"]
}

resource "azurerm_network_interface" "main" {
  name                = "nic"
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
  ip_configuration {
    name                          = "internal"
    subnet_id                     = azurerm_subnet.internal.id
    private_ip_address_allocation = "Dynamic"
  }
  tags = local.tags
}

resource "azurerm_managed_disk" "home" {
  name                 = "home"
  location             = azurerm_resource_group.main.location
  resource_group_name  = azurerm_resource_group.main.name
  create_option        = "Empty"
  storage_account_type = "StandardSSD_LRS"
  disk_size_gb         = data.coder_parameter.home_size.value
  tags                 = local.tags
}

# Azure needs an admin key; cloud-init replaces the users, so nobody holds this one.
resource "tls_private_key" "unused" {
  algorithm = "ED25519"
}

resource "azurerm_linux_virtual_machine" "main" {
  count                 = data.coder_workspace.me.start_count
  name                  = "vm"
  resource_group_name   = azurerm_resource_group.main.name
  location              = azurerm_resource_group.main.location
  size                  = data.coder_parameter.instance_type.value
  computer_name         = lower(data.coder_workspace.me.name)
  admin_username        = "adminuser"
  network_interface_ids = [azurerm_network_interface.main.id]
  user_data             = data.cloudinit_config.user_data.rendered
  admin_ssh_key {
    username   = "adminuser"
    public_key = tls_private_key.unused.public_key_openssh
  }
  os_disk {
    caching              = "ReadWrite"
    storage_account_type = "Standard_LRS"
  }
  source_image_reference {
    publisher = "Canonical"
    offer     = "ubuntu-24_04-lts"
    sku       = "server"
    version   = "latest"
  }
  tags = local.tags
}

# A stop destroys this before the VM, so the disk leaves a VM that is still running, and nothing in the VM gets to stop
# Vespiary first (docs/deployment/coder.md#stopping-a-workspace). No host cache: Azure refuses one on disks over
# 4095 GB, which home_size allows, and supports ReadWrite only for programs that write their cached data out themselves.
# The cache would start empty on every start anyway, since the VM is new each time.
resource "azurerm_virtual_machine_data_disk_attachment" "home" {
  count              = data.coder_workspace.me.transition == "start" ? 1 : 0
  managed_disk_id    = azurerm_managed_disk.home.id
  virtual_machine_id = azurerm_linux_virtual_machine.main[0].id
  lun                = "10"
  caching            = "None"
}

resource "coder_metadata" "vm" {
  count       = data.coder_workspace.me.start_count
  resource_id = azurerm_linux_virtual_machine.main[0].id
  item {
    key   = "size"
    value = azurerm_linux_virtual_machine.main[0].size
  }
}

resource "coder_metadata" "home" {
  resource_id = azurerm_managed_disk.home.id
  item {
    key   = "size"
    value = "${data.coder_parameter.home_size.value} GiB"
  }
}
