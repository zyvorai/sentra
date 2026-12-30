// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import org.jetbrains.intellij.platform.gradle.TestFrameworkType

plugins {
    java
    id("org.jetbrains.intellij.platform") version "2.20.1"
}

group = "dev.zyvor"
version = "0.1.0"

repositories {
    mavenCentral()
    intellijPlatform { defaultRepositories() }
}

dependencies {
    intellijPlatform {
        intellijIdeaCommunity("2024.2.5")
        testFramework(TestFrameworkType.Platform)
    }
    testImplementation("junit:junit:4.13.2")
}

java {
    toolchain { languageVersion = JavaLanguageVersion.of(21) }
}

intellijPlatform {
    buildSearchableOptions = false
    pluginConfiguration {
        ideaVersion {
            sinceBuild = "242"
            untilBuild = provider { null }
        }
    }
    pluginVerification {
        ides { create("IC", "2024.2.5") }
    }
}

tasks.processResources {
    // One bridge for both editors, so they authenticate and check writes identically.
    from("../vscode/bridge.py") { into("bridge") }
    from("../../LICENSE") { into("META-INF") }
}

tasks.test {
    // Set SENTRA_TEST_PYTHON to an interpreter with the SDK installed to run the bridge tests.
    val python = providers.environmentVariable("SENTRA_TEST_PYTHON").orElse("")
    inputs.property("sentraPython", python)
    systemProperty("sentra.python", python.get())
}
