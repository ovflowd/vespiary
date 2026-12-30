# Runs without a Coder or an Azure account, against made-up ones: terraform init && terraform test

mock_provider "azurerm" {
  # The provider checks the form of these ids.
  mock_resource "azurerm_subnet" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/web/providers/Microsoft.Network/virtualNetworks/web/subnets/web"
    }
  }
  mock_resource "azurerm_network_interface" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/web/providers/Microsoft.Network/networkInterfaces/web"
    }
  }
  mock_resource "azurerm_managed_disk" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/web/providers/Microsoft.Compute/disks/web"
    }
  }
  mock_resource "azurerm_linux_virtual_machine" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/web/providers/Microsoft.Compute/virtualMachines/web"
    }
  }
}

mock_provider "coder" {
  mock_data "coder_parameter" {
    defaults = {
      value = ""
    }
  }
  mock_data "coder_workspace" {
    defaults = {
      name        = "web"
      start_count = 1
      transition  = "start"
    }
  }
  mock_data "coder_workspace_owner" {
    defaults = {
      name      = "alice"
      full_name = "Alice"
    }
  }
}

override_module {
  target = module.azure_region
  outputs = {
    value = "westeurope"
  }
}

override_data {
  target = data.coder_parameter.max_jobs
  values = {
    value = "3"
  }
}

override_data {
  target = data.coder_parameter.instance_type
  values = {
    value = "Standard_D4s_v5"
  }
}

override_data {
  target = data.coder_parameter.home_size
  values = {
    value = "64"
  }
}

variables {
  azure_subscription_id = "00000000-0000-0000-0000-000000000000"
}

run "own_vespiary" {
  assert {
    condition     = strcontains(base64decode(azurerm_linux_virtual_machine.main[0].user_data), "|| set -- '--owner' 'Alice'\n")
    error_message = "The first boot does not set up a Vespiary of its own."
  }
  assert {
    condition     = strcontains(base64decode(azurerm_linux_virtual_machine.main[0].user_data), "if [ \"false\" = true ] && [ ! -e /home/vespiary/config.yaml ]; then")
    error_message = "The first boot waits for a join."
  }
  assert {
    condition     = length(coder_script.credentials) + length(coder_script.join) == 0
    error_message = "A script runs without a credential or a join."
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
  # The whole text, because a join that fails must stop the script: once the file is gone, cloud-init goes on.
  assert {
    condition     = coder_script.join[0].script == <<-EOT
      set -eu
      until [ -e /run/vespiary-join ] || sudo test -e /home/vespiary/config.yaml; do sleep 5; done
      if [ -e /run/vespiary-join ]; then
        /usr/local/bin/vespiary nodes add --help | grep -q -e --script || {
          echo 'This release of Vespiary is too old to join with a code: use a newer one' >&2
          exit 1
        }
        set -- '--join' 'https://vespiary.example.com' '--token' 'env:VESPIARY_INIT_JOIN_CODE'
      else
        [ -z "$${VESPIARY_INIT_JOIN_CODE:-}" ] || echo 'This workspace already has a Vespiary, so this start does not use the join code. To join again, run `vespiary init --join <address> --code -` in the terminal, then restart the workspace.'
        set --
        until curl -fsS -o /dev/null http://localhost:7700/healthz; do sleep 5; done
      fi
      sudo --preserve-env=${join(",", keys(local.credentials))} -u vespiary -H env VESPIARY_HOME=/home/vespiary \
        /usr/local/bin/vespiary init --non-interactive "$@" '--account' 'codex=env:VESPIARY_INIT_OPENAI'
      sudo rm -f /run/vespiary-join
    EOT
    error_message = "The agent's script does not join the primary as it should."
  }
  assert {
    condition     = coder_script.join[0].run_on_start
    error_message = "The agent's script does not run."
  }
  assert {
    condition     = local.init_args == ""
    error_message = "cloud-init adds chat channels to a node."
  }
  assert {
    condition     = strcontains(base64decode(azurerm_linux_virtual_machine.main[0].user_data), "if [ \"true\" = true ] && [ ! -e /home/vespiary/config.yaml ]; then")
    error_message = "The first boot does not wait for the join."
  }
  assert {
    condition     = length(coder_script.credentials) == 0
    error_message = "A script that sets up a Vespiary of its own runs beside the join."
  }
  assert {
    condition = coder_env.credentials["VESPIARY_INIT_JOIN_CODE"].value == "vsp_code" && !anytrue([
      for text in [coder_script.join[0].script, base64decode(azurerm_linux_virtual_machine.main[0].user_data)] :
      strcontains(text, "vsp_code")
    ])
    error_message = "The join code does not come through the agent's environment alone."
  }
  assert {
    condition     = keys(yamldecode(local.bootstrap).seed.settings) == ["providers", "swarm"] && yamldecode(local.bootstrap).executor.agentUser == "vespiary-agent"
    error_message = "A node gets an orchestrator, or loses its number of jobs or its agent user."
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
