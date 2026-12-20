output "public_ip" {
  value = azurerm_public_ip.this.ip_address
}

output "ssh" {
  value = "ssh azureuser@${azurerm_public_ip.this.ip_address}"
}

output "console_tunnel" {
  description = "Open https://127.0.0.1:9195 after running this (the console listens on loopback only)."
  value       = "ssh -L 9195:127.0.0.1:9195 azureuser@${azurerm_public_ip.this.ip_address}"
}

output "admin_password_command" {
  description = "The admin password is generated on the VM and is not in Terraform state."
  value       = "ssh azureuser@${azurerm_public_ip.this.ip_address} 'sudo cat /home/sentra/sentra-run/secrets/admin_password'"
}
