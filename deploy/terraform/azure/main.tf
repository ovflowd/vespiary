# One Ubuntu 24.04 machine on Azure that becomes a Vespiary node on its first boot. The script of
# `vespiary nodes add --script` does that, so nothing here is about Vespiary. The guide: docs/deployment/cloud.md.

terraform {
  required_version = ">= 1.9"
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 5.16"
    }
  }
}

variable "subscription_id" {
  type        = string
  description = "Azure subscription the machine is created in."
}

variable "region" {
  type        = string
  description = "Azure region, such as westeurope."
}

variable "name" {
  type        = string
  description = "Name of the machine and of what belongs to it: lowercase letters, digits and hyphens."
}

variable "size" {
  type        = string
  default     = "Standard_D4s_v5"
  description = "Machine type, x86-64. Plan about 2 GiB of memory for each job at once."
}

variable "disk_size" {
  type        = number
  default     = 64
  description = "Size of the disk in GB. It holds the repositories, the worktrees and the sign-ins."
}

variable "script" {
  type        = string
  description = "File that `vespiary nodes add --script` made. The machine runs it on its first boot."
}

variable "ssh_key" {
  type        = string
  description = "Your public SSH key, for the user ubuntu. The machine takes it on its first boot."
}

variable "ssh_from" {
  type        = string
  default     = null
  description = "IPv4 addresses that may open SSH, such as 203.0.113.7/32. Without it nothing can connect."
}

provider "azurerm" {
  features {}
  subscription_id = var.subscription_id
  # A subscription that never had a machine needs these two, and since 5.0 the provider registers none by itself.
  resource_providers_to_register = ["Microsoft.Compute", "Microsoft.Network"]
}

resource "azurerm_resource_group" "main" {
  name     = var.name
  location = var.region
}

resource "azurerm_virtual_network" "main" {
  name                = var.name
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
  address_space       = ["10.0.0.0/24"]
}

resource "azurerm_subnet" "main" {
  name                 = var.name
  resource_group_name  = azurerm_resource_group.main.name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = ["10.0.0.0/24"]
}

resource "azurerm_network_security_group" "main" {
  name                = var.name
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
}

resource "azurerm_subnet_network_security_group_association" "main" {
  subnet_id                 = azurerm_subnet.main.id
  network_security_group_id = azurerm_network_security_group.main.id
}

# Not inside the group: there, the rule would stay when ssh_from is taken out again.
resource "azurerm_network_security_rule" "ssh" {
  count                       = var.ssh_from == null ? 0 : 1
  name                        = "ssh"
  resource_group_name         = azurerm_resource_group.main.name
  network_security_group_name = azurerm_network_security_group.main.name
  priority                    = 100
  direction                   = "Inbound"
  access                      = "Allow"
  protocol                    = "Tcp"
  source_address_prefix       = var.ssh_from
  source_port_range           = "*"
  destination_address_prefix  = "*"
  destination_port_range      = "22"
}

# The machine's way out to the internet, so needed without ssh_from too. Azure is retiring the one it gave by default.
resource "azurerm_public_ip" "main" {
  name                = var.name
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
  allocation_method   = "Static"
}

resource "azurerm_network_interface" "main" {
  name                = var.name
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location
  ip_configuration {
    name                          = "main"
    subnet_id                     = azurerm_subnet.main.id
    private_ip_address_allocation = "Dynamic"
    public_ip_address_id          = azurerm_public_ip.main.id
  }
}

resource "azurerm_linux_virtual_machine" "main" {
  name                  = var.name
  resource_group_name   = azurerm_resource_group.main.name
  location              = azurerm_resource_group.main.location
  size                  = var.size
  network_interface_ids = [azurerm_network_interface.main.id]
  custom_data           = filebase64(var.script)
  admin_username        = "ubuntu"
  admin_ssh_key {
    username   = "ubuntu"
    public_key = var.ssh_key
  }
  os_disk {
    caching              = "ReadWrite"
    storage_account_type = "StandardSSD_LRS"
    disk_size_gb         = var.disk_size
  }
  source_image_reference {
    publisher = "Canonical"
    offer     = "ubuntu-24_04-lts"
    sku       = "server"
    version   = "latest"
  }
  lifecycle {
    # Each is for the first boot. A change would delete the machine, with its sign-ins, and make a new one.
    ignore_changes = [admin_ssh_key, custom_data]
  }
}

output "address" {
  description = "For ssh ubuntu@<address>, when ssh_from is set."
  value       = azurerm_public_ip.main.ip_address
}
