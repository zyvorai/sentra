output "instance_name" {
  value = google_compute_instance.this.name
}

output "external_ip" {
  value = try(google_compute_instance.this.network_interface[0].access_config[0].nat_ip, "")
}

output "ssh" {
  value = "ssh ${local.ssh_user}@${try(google_compute_instance.this.network_interface[0].access_config[0].nat_ip, "<no external ip>")}"
}

output "console_tunnel" {
  description = "Open https://127.0.0.1:9195 after running this (the console listens on loopback only)."
  value       = "ssh -L 9195:127.0.0.1:9195 ${local.ssh_user}@${try(google_compute_instance.this.network_interface[0].access_config[0].nat_ip, "<no external ip>")}"
}

output "admin_password_command" {
  description = "The admin password is generated on the instance and is not in Terraform state."
  value       = "ssh ${local.ssh_user}@${try(google_compute_instance.this.network_interface[0].access_config[0].nat_ip, "<no external ip>")} 'sudo cat /home/sentra/sentra-run/secrets/admin_password'"
}
