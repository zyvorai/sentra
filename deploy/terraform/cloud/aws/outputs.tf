output "instance_id" {
  value = aws_instance.this.id
}

output "public_ip" {
  value = aws_instance.this.public_ip
}

output "ssh" {
  value = "ssh ubuntu@${aws_instance.this.public_ip}"
}

output "console_tunnel" {
  description = "Open https://127.0.0.1:9195 after running this (the console listens on loopback only)."
  value       = "ssh -L 9195:127.0.0.1:9195 ubuntu@${aws_instance.this.public_ip}"
}

output "admin_password_command" {
  description = "The admin password is generated on the instance and is not in Terraform state."
  value       = "ssh ubuntu@${aws_instance.this.public_ip} 'sudo cat /home/sentra/sentra-run/secrets/admin_password'"
}

output "bootstrap_log" {
  value = "ssh ubuntu@${aws_instance.this.public_ip} 'sudo tail -f /var/log/sentra-bootstrap.log'"
}
