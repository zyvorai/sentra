// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/zyvorai/sentra/tools/sentra-doctor/internal/bundle"
	"github.com/zyvorai/sentra/tools/sentra-doctor/internal/doctor"
)

var version = "dev"

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	if len(args) == 0 {
		args = []string{"check"}
	}
	switch args[0] {
	case "check":
		return runCheck(args[1:])
	case "bundle":
		return runBundle(args[1:])
	case "version", "--version", "-version":
		fmt.Println(version)
		return 0
	case "help", "--help", "-h":
		usage()
		return 0
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n\n", args[0])
		usage()
		return 2
	}
}

func commonFlags(fs *flag.FlagSet, cfg *doctor.Config, format *string) {
	fs.StringVar(&cfg.SentraURL, "sentra-url", cfg.SentraURL, "Sentra liveness endpoint URL (/health)")
	fs.StringVar(&cfg.SentraReadyURL, "sentra-ready-url", cfg.SentraReadyURL, "Sentra readiness endpoint URL (/readyz)")
	// Deprecated aliases kept so existing scripts and CI keep working.
	fs.StringVar(&cfg.SentraURL, "fabric-url", cfg.SentraURL, "deprecated alias of --sentra-url")
	fs.StringVar(&cfg.SentraReadyURL, "fabric-ready-url", cfg.SentraReadyURL, "deprecated alias of --sentra-ready-url")
	fs.StringVar(&cfg.FluxVMAddress, "fluxvm-address", cfg.FluxVMAddress, "FluxVM TCP address")
	fs.StringVar(&cfg.FluxVMReadyURL, "fluxvm-ready-url", cfg.FluxVMReadyURL, "FluxVM readiness endpoint URL (/readyz)")
	fs.StringVar(&cfg.DataDir, "data-dir", cfg.DataDir, "Sentra state/data directory")
	fs.Uint64Var(&cfg.MinimumFreeGiB, "min-free-gib", cfg.MinimumFreeGiB, "minimum free space required")
	fs.DurationVar(&cfg.HTTPTimeout, "http-timeout", cfg.HTTPTimeout, "HTTP check timeout")
	fs.DurationVar(&cfg.TCPTimeout, "tcp-timeout", cfg.TCPTimeout, "FluxVM TCP check timeout")
	fs.BoolVar(&cfg.StrictServices, "strict-services", false, "treat Sentra/FluxVM unreachability as failure instead of warning")
	fs.BoolVar(&cfg.SkipServicePing, "skip-service-ping", false, "skip Sentra and FluxVM reachability checks")
	fs.StringVar(format, "output", "table", "output format: table or json")
}

func runCheck(args []string) int {
	cfg := doctor.DefaultConfig()
	var format string
	fs := flag.NewFlagSet("check", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	commonFlags(fs, &cfg, &format)
	if err := fs.Parse(args); err != nil {
		return 2
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	report := doctor.Run(ctx, cfg, version)
	if format == "json" {
		if err := doctor.WriteJSON(os.Stdout, report); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 2
		}
	} else if format == "table" {
		doctor.WriteTable(os.Stdout, report)
	} else {
		fmt.Fprintf(os.Stderr, "unsupported output format %q (use table or json)\n", format)
		return 2
	}
	if report.Summary.Failed > 0 {
		return 1
	}
	return 0
}

func runBundle(args []string) int {
	cfg := doctor.DefaultConfig()
	var format, output, configPath string
	var includeConfig, includeLogs bool
	fs := flag.NewFlagSet("bundle", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	commonFlags(fs, &cfg, &format)
	fs.StringVar(&output, "file", "", "output .tar.gz path")
	fs.StringVar(&configPath, "config", "/etc/sentrad/sentrad.toml", "Sentra config path; only metadata is included by default")
	fs.BoolVar(&includeConfig, "include-config", false, "include a redacted copy of the Sentra config")
	fs.BoolVar(&includeLogs, "include-logs", false, "include redacted recent service journal output")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	report := doctor.Run(ctx, cfg, version)
	path, err := bundle.Create(report, bundle.Options{
		OutputPath: output, ConfigPath: configPath,
		IncludeConfig: includeConfig, IncludeLogs: includeLogs,
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, "bundle:", err)
		return 2
	}
	fmt.Printf("Support bundle written to %s\n", path)
	fmt.Println("Secrets are redacted best-effort; review the archive before sharing it outside your organization.")
	if report.Summary.Failed > 0 {
		return 1
	}
	return 0
}

func usage() {
	fmt.Print(`sentra-doctor - Sentra production preflight and support bundle

Usage:
  sentra-doctor check [flags]
  sentra-doctor bundle [flags]
  sentra-doctor version

Examples:
  sentra-doctor check
  sentra-doctor check --output json --skip-service-ping
  sentra-doctor check --strict-services --min-free-gib 50
  sudo sentra-doctor bundle --include-logs
`)
}
