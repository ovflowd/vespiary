# Runs without an account, against a made-up Azure: terraform init && terraform test

mock_provider "azurerm" {
  # The provider checks the form of these ids.
  mock_resource "azurerm_subnet" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/cloud-1/providers/Microsoft.Network/virtualNetworks/cloud-1/subnets/cloud-1"
    }
  }
  mock_resource "azurerm_network_security_group" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/cloud-1/providers/Microsoft.Network/networkSecurityGroups/cloud-1"
    }
  }
  mock_resource "azurerm_public_ip" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/cloud-1/providers/Microsoft.Network/publicIPAddresses/cloud-1"
    }
  }
  mock_resource "azurerm_network_interface" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/cloud-1/providers/Microsoft.Network/networkInterfaces/cloud-1"
    }
  }
}

variables {
  subscription_id = "00000000-0000-0000-0000-000000000000"
  region          = "westeurope"
  name            = "cloud-1"
  script          = "README.md" # any file does here
  ssh_key         = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIH4jy8SSL8H3cvUvTOO4XxyE+Z6iiSFuER0QPa6ZrIAS test"
}

run "new_machine" {
  assert {
    condition     = azurerm_linux_virtual_machine.main.custom_data == filebase64("README.md")
    error_message = "The machine does not get the script."
  }
  assert {
    condition     = length(azurerm_network_security_rule.ssh) + length(azurerm_network_security_group.main.security_rule) == 0
    error_message = "SSH is open without ssh_from."
  }
  assert {
    condition     = one(azurerm_network_interface.main.ip_configuration).public_ip_address_id == azurerm_public_ip.main.id
    error_message = "The machine has no public address."
  }
}

run "changed_script" {
  variables {
    script  = "main.tf"
    ssh_key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIH4jy8SSL8H3cvUvTOO4XxyE+Z6iiSFuER0QPa6ZrIAS changed"
  }
  assert {
    condition     = azurerm_linux_virtual_machine.main.custom_data == filebase64("README.md")
    error_message = "A changed script makes a new machine."
  }
  assert {
    condition     = one(azurerm_linux_virtual_machine.main.admin_ssh_key).public_key == "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIH4jy8SSL8H3cvUvTOO4XxyE+Z6iiSFuER0QPa6ZrIAS test"
    error_message = "A changed SSH key makes a new machine."
  }
}

run "ssh_from" {
  variables {
    ssh_from = "203.0.113.7/32"
  }
  assert {
    condition = [
      for rule in azurerm_network_security_rule.ssh :
      [rule.access, rule.direction, rule.destination_port_range, rule.source_address_prefix]
    ] == [["Allow", "Inbound", "22", "203.0.113.7/32"]]
    error_message = "SSH is not open for ssh_from alone."
  }
}
