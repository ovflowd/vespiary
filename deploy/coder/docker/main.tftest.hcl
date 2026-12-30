# Runs without a Coder or Docker, against made-up ones: terraform init && terraform test

mock_provider "docker" {}

mock_provider "coder" {
  mock_data "coder_provisioner" {
    defaults = {
      arch = "amd64"
    }
  }
  mock_data "coder_parameter" {
    defaults = {
      value = ""
    }
  }
  mock_data "coder_workspace" {
    defaults = {
      name        = "web"
      start_count = 1
    }
  }
  mock_data "coder_workspace_owner" {
    defaults = {
      name      = "alice"
      full_name = "Alice"
    }
  }
}

override_data {
  target = data.coder_parameter.max_jobs
  values = {
    value = "3"
  }
}

run "own_vespiary" {
  assert {
    condition     = strcontains(coder_script.vespiary.script, "|| set -- '--owner' 'Alice'\n")
    error_message = "The first start does not set up a Vespiary of its own."
  }
  assert {
    condition     = startswith(coder_script.vespiary.script, "set -eu\nseed=$(mktemp)\n")
    error_message = "A workspace that does not join goes through the checks of one that does."
  }
  assert {
    condition     = keys(yamldecode(local.bootstrap).seed.settings) == ["orchestrator", "providers", "swarm"]
    error_message = "The orchestrator and the swarm are not seeded."
  }
}

run "joins" {
  override_data {
    target = data.coder_parameter.primary_url
    values = {
      value = "https://vespiary.example.com"
    }
  }
  override_data {
    target = data.coder_parameter.join_code
    values = {
      value = "vsp_code"
    }
  }
  override_data {
    target = data.coder_parameter.openai_api_key
    values = {
      value = "sk-key"
    }
  }
  # The primary has these itself. With a chat channel, init would stop and ask for its terms.
  override_data {
    target = data.coder_parameter.public_url
    values = {
      value = "https://web.example.com"
    }
  }
  override_data {
    target = data.coder_parameter.projects
    values = {
      value = "web=https://example.com/web.git"
    }
  }
  override_data {
    target = data.coder_parameter.whatsapp
    values = {
      value = "true"
    }
  }
  override_data {
    target = data.coder_parameter.telegram_bot_token
    values = {
      value = "123:abc"
    }
  }
  # The whole text, because a join that fails must stop the script: any line that goes on starts another Vespiary.
  assert {
    condition     = coder_script.vespiary.script == <<-EOT
      set -eu
      if [ ! -e /var/lib/vespiary/config.yaml ]; then
        vespiary nodes add --help | grep -q -e --script || {
          echo 'This release of Vespiary is too old to join with a code: use a newer one' >&2
          exit 1
        }
      elif [ -n "$${VESPIARY_INIT_JOIN_CODE:-}" ]; then
        echo 'This workspace already has a Vespiary, so this start does not use the join code. To join again, run `vespiary init --join <address> --code -` in the terminal, then restart the workspace.'
      fi
      seed=$(mktemp)
      echo '${base64encode(local.bootstrap)}' | base64 -d >"$seed"
      set --
      [ -e /var/lib/vespiary/config.yaml ] || set -- '--join' 'https://vespiary.example.com' '--token' 'env:VESPIARY_INIT_JOIN_CODE'
      vespiary init --config "$seed" --non-interactive "$@" '--account' 'codex=env:VESPIARY_INIT_OPENAI'
      rm -f "$seed"
      mkdir -p /var/lib/vespiary/logs
      nohup env -u CODER_AGENT_TOKEN -u GIT_ASKPASS -u GIT_SSH_COMMAND ${join(" ", [for name in keys(local.credentials) : "-u ${name}"])} sh -c 'while :; do vespiary daemon; sleep 5; done' >>/var/lib/vespiary/logs/daemon.log 2>&1 &
      echo "Vespiary is starting."
    EOT
    error_message = "The startup script does not join the primary as it should."
  }
  assert {
    condition     = coder_script.vespiary.run_on_start
    error_message = "The startup script does not run."
  }
  assert {
    condition     = coder_env.credentials["VESPIARY_INIT_JOIN_CODE"].value == "vsp_code" && !strcontains(coder_script.vespiary.script, "vsp_code")
    error_message = "The join code does not come through the agent's environment alone."
  }
  assert {
    condition     = strcontains(coder_script.vespiary.script, "-u VESPIARY_INIT_JOIN_CODE ")
    error_message = "The daemon gets the join code."
  }
  assert {
    condition     = keys(yamldecode(local.bootstrap).seed.settings) == ["providers", "swarm"]
    error_message = "A node gets an orchestrator, or loses its own number of jobs."
  }
}

run "code_without_address" {
  command = plan
  override_data {
    target = data.coder_parameter.join_code
    values = {
      value = "vsp_code"
    }
  }
  expect_failures = [coder_agent.main]
}
