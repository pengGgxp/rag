"""Validate the production configuration contract without loading secrets."""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path, PurePosixPath

import yaml

ROOT = Path(__file__).resolve().parent
REQUIRED_SERVICES = {
    "db",
    "redis",
    "minio",
    "api",
    "worker",
    "preview",
    "web",
    "migrate",
    "migrate-heads",
    "migrate-rehearsal",
}
APPLICATION_SERVICES = {
    "api",
    "worker",
    "preview",
    "web",
    "migrate",
    "migrate-heads",
    "migrate-rehearsal",
}

# 这里登记 backend/app/infra/config.py 读取的环境变量，以便检查新增配置。
# 已从后端删除、仅需从历史服务器 app.env 剥离的历史键见 LEGACY_APP_KEYS。
APP_KEYS = {
    "DATABASE_URL",
    "REDIS_URL",
    "S3_ENDPOINT",
    "S3_ACCESS_KEY",
    "S3_SECRET_KEY",
    "S3_BUCKET",
    "S3_REGION",
    "EMBEDDING_BASE_URL",
    "EMBEDDING_API_KEY",
    "EMBEDDING_MODEL",
    "EMBEDDING_DIMENSION",
    "EMBEDDING_TIMEOUT_SECONDS",
    "LLM_BASE_URL",
    "LLM_API_KEY",
    "LLM_MODEL",
    "LLM_TIMEOUT_SECONDS",
    "MCP_CREDENTIAL_KEY",
    "MCP_ALLOWED_PRIVATE_HOSTS",
    "MCP_TIMEOUT_SECONDS",
    "PDF_PARSER",
    "ALIYUN_ACCESS_KEY_ID",
    "ALIYUN_ACCESS_KEY_SECRET",
    "DOCMIND_TIMEOUT_SECONDS",
    "DOCMIND_POLL_SECONDS",
    "FRONTEND_URL",
    "API_PUBLIC_URL",
    "PREVIEW_DOMAIN",
    "PREVIEW_ENABLED",
    "PREVIEW_CACHE_MAX_BYTES",
    "PREVIEW_CACHE_IDLE_SECONDS",
    "AUTH_COOKIE_SECURE",
    "AUTH_SESSION_HOURS",
    "AUTH_SECRET_KEY",
    "OIDC_NAME",
    "OIDC_METADATA_URL",
    "OIDC_CLIENT_ID",
    "OIDC_CLIENT_SECRET",
    "SMTP_HOST",
    "SMTP_PORT",
    "SMTP_USERNAME",
    "SMTP_PASSWORD",
    "SMTP_FROM",
    "SMTP_STARTTLS",
    "SITE_CONFIG_ENCRYPTION_KEY",
    "ZHIFUX_ENABLED",
    "ZHIFUX_API_BASE_URL",
    "ZHIFUX_MERCHANT_NUM",
    "ZHIFUX_SECRET",
    "ZHIFUX_PAY_TYPE",
    "ZHIFUX_PAYMENT_METHODS_JSON",
    "RECHARGE_PACKAGES_JSON",
    "ZHIFUX_CUSTOM_RECHARGE_ENABLED",
    "ZHIFUX_CUSTOM_CREDITS_PER_YUAN",
    "EZFP_ENABLED",
    "EZFP_API_BASE_URL",
    "EZFP_PID",
    "EZFP_PAY_TYPE",
    "EZFP_PAYMENT_METHODS_JSON",
    "EZFP_PRIVATE_KEY",
    "EZFP_PUBLIC_KEY",
    "EZFP_RECHARGE_PACKAGES_JSON",
    "EZFP_CUSTOM_RECHARGE_ENABLED",
    "EZFP_CUSTOM_CREDITS_PER_YUAN",
    "PAYMENT_TRUSTED_PROXY_IPS",
    "USAGE_AUTHORIZATION_HOLD_CREDITS",
    "WORKSPACE_EXECUTOR_URL",
    "RESOURCE_CACHE_DIR",
    "RESOURCE_CACHE_MAX_BYTES",
    "RESOURCE_CACHE_IDLE_SECONDS",
    "WORKSPACE_RUNNER_IMAGE",
    "WORKSPACE_FILE_RETENTION_DAYS",
    "WORKSPACE_FILE_QUOTA_MB",
    "DEPLOY_CONTROL_TOKEN",
    "APP_VERSION",
    "GIT_COMMIT",
    "CONFIG_CONTRACT",
    "DEPLOYMENT_ROLLBACK",
}

REQUIRED_APP_KEYS = {
    "DATABASE_URL",
    "REDIS_URL",
    "FRONTEND_URL",
    "API_PUBLIC_URL",
    "AUTH_COOKIE_SECURE",
    "AUTH_SECRET_KEY",
    "SITE_CONFIG_ENCRYPTION_KEY",
    "MCP_CREDENTIAL_KEY",
    "PREVIEW_ENABLED",
    "PREVIEW_DOMAIN",
    "DEPLOY_CONTROL_TOKEN",
    "APP_VERSION",
    "GIT_COMMIT",
    "CONFIG_CONTRACT",
    "DEPLOYMENT_ROLLBACK",
}

GENERATED_APP_KEYS = {
    "DEPLOY_CONTROL_TOKEN",
    "APP_VERSION",
    "GIT_COMMIT",
    "CONFIG_CONTRACT",
    "DEPLOYMENT_ROLLBACK",
}

# Kept in the server file for release validation, not read by backend Settings.
BUILD_METADATA_KEYS = {"NEXT_PUBLIC_API_URL"}

# 旧题库工作台桥接的三个键已从 backend Settings 和后端删除。历史服务器
# app.env 可能仍保留它们等待人工清理，因此审计接受并单独报告，但发布
# compose 不得挂载旧受保护文件，也不得把这些键传给任何服务。
LEGACY_WORKBENCH_ENV_FILE = ".env.question-workbench"
LEGACY_APP_KEYS = {
    "QUESTION_WORKBENCH_URL",
    "QUESTION_WORKBENCH_SECRET",
    "QUESTION_WORKBENCH_API_URL",
}

DEPLOYMENT_KEYS = {
    "POSTGRES_PASSWORD",
    "ZHIKU_APP_ENV_FILE",
    "RUSTFS_ACCESS_KEY",
    "RUSTFS_SECRET_KEY",
}

GENERATED_COMPOSE_KEYS = {
    "API_IMAGE",
    "WORKER_IMAGE",
    "WEB_IMAGE",
    "APP_VERSION",
    "GIT_COMMIT",
    "CONFIG_CONTRACT",
    "DEPLOYMENT_ROLLBACK",
    "MIGRATION_DATABASE_URL",
}

COMPOSE_KEYS = DEPLOYMENT_KEYS | GENERATED_COMPOSE_KEYS

COMPOSE_VARIABLE = re.compile(r"\$\{([A-Z][A-Z0-9_]*)")
DIGEST_IMAGE = re.compile(
    r"^(?:[a-z0-9.-]+(?::[0-9]+)?/)?[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$"
)


def fail(message: str) -> None:
    raise ValueError(message)


def parse_env(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if "=" not in line:
            fail(f"{path.name}:{number}: expected KEY=VALUE")
        key, value = line.split("=", 1)
        if not re.fullmatch(r"[A-Z][A-Z0-9_]*", key):
            fail(f"{path.name}:{number}: invalid env key")
        if key in values:
            fail(f"{path.name}:{number}: duplicate env key: {key}")
        values[key] = value
    return values


def validate(
    compose_path: Path,
    app_template: Path,
    deployment_template: Path | None = None,
) -> list[str]:
    """Validate Compose plus the separate application/deployment tables."""
    compose_text = compose_path.read_text(encoding="utf-8")
    compose = yaml.safe_load(compose_text)
    services = compose.get("services") if isinstance(compose, dict) else None
    if not isinstance(services, dict):
        fail("compose must contain a services mapping")
    missing = REQUIRED_SERVICES - set(services)
    unknown = set(services) - REQUIRED_SERVICES
    if missing or unknown:
        fail(f"service contract mismatch: missing={sorted(missing)} unknown={sorted(unknown)}")

    for name, service in services.items():
        if not isinstance(service, dict):
            fail(f"{name}: service must be a mapping")
        if "build" in service:
            fail(f"{name}: build is forbidden in production")
        image = service.get("image")
        if not isinstance(image, str) or not image:
            fail(f"{name}: image is required")
        if "${" not in image and not DIGEST_IMAGE.match(image):
            fail(f"{name}: image must use an immutable sha256 digest")
        if ":latest" in image or (
            ":" in image.rsplit("/", 1)[-1]
            and "@" not in image
            and "${" not in image
        ):
            fail(f"{name}: floating image tags are forbidden")
        if name in APPLICATION_SERVICES:
            volumes = service.get("volumes", [])
            if any(isinstance(item, dict) and item.get("type") == "bind" for item in volumes):
                fail(f"{name}: source bind mounts are forbidden")
        raw_env_files = service.get("env_file", [])
        if isinstance(raw_env_files, (str, dict)):
            raw_env_files = [raw_env_files]
        env_files = {
            item.get("path") if isinstance(item, dict) else item
            for item in raw_env_files
            if isinstance(item, (str, dict))
        }
        environment = service.get("environment", {})
        if isinstance(environment, dict):
            environment_keys = set(environment)
        elif isinstance(environment, list):
            environment_keys = {
                str(item).split("=", 1)[0].strip()
                for item in environment
                if isinstance(item, str)
            }
        else:
            environment_keys = set()
        legacy_env_mounted = any(
            isinstance(path, str)
            and PurePosixPath(path.replace("\\", "/")).name
            == LEGACY_WORKBENCH_ENV_FILE
            for path in env_files
        )
        if legacy_env_mounted:
            fail(f"{name}: legacy question workbench env file must not be mounted")
        leaked = LEGACY_APP_KEYS & environment_keys
        if leaked:
            fail(
                f"{name}: legacy question workbench settings must not be passed: "
                f"{sorted(leaked)}"
            )

    if services["api"].get("ports") != ["127.0.0.1:8000:8000"]:
        fail("api must only bind to loopback")
    if services["web"].get("ports") != ["127.0.0.1:3000:3000"]:
        fail("web must only bind to loopback")
    if services["preview"].get("ports") != ["127.0.0.1:8001:8001"]:
        fail("preview must only bind to loopback")
    if services["db"].get("ports") or services["redis"].get("ports") or services["minio"].get("ports"):
        fail("infrastructure services must not publish host ports")
    db_environment = services["db"].get("environment", {})
    if not isinstance(db_environment, dict):
        fail("db environment must be a mapping")
    if db_environment.get("POSTGRES_PASSWORD") != "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required}":
        fail("db password must be required from the protected environment")

    compose_keys = set(COMPOSE_VARIABLE.findall(compose_text))
    undocumented = compose_keys - COMPOSE_KEYS
    if undocumented:
        fail(f"Compose uses undocumented variables: {sorted(undocumented)}")

    app_values = parse_env(app_template)
    unknown_app = (
        set(app_values) - APP_KEYS - BUILD_METADATA_KEYS - LEGACY_APP_KEYS
    )
    if unknown_app:
        fail(f"application env table contains undocumented keys: {sorted(unknown_app)}")
    missing_app = (APP_KEYS | BUILD_METADATA_KEYS) - set(app_values)
    if missing_app:
        fail(f"application env table is missing required keys: {sorted(missing_app)}")

    if deployment_template is None:
        fail("a separate deployment env table is required")
    deployment_values = parse_env(deployment_template)
    application_keys = set(deployment_values) - DEPLOYMENT_KEYS - GENERATED_COMPOSE_KEYS
    if application_keys:
        fail(
            "deployment env table must not contain application keys: "
            f"{sorted(application_keys)}"
        )
    missing_deployment = DEPLOYMENT_KEYS - set(deployment_values)
    if missing_deployment:
        fail(f"deployment env table is missing keys: {sorted(missing_deployment)}")

    # deploy_release.py derives these from app.env while generating
    # .env.release. They must not be duplicated in the operator template.
    effective_compose_values = dict(deployment_values)
    missing_compose = COMPOSE_KEYS - set(effective_compose_values) - GENERATED_COMPOSE_KEYS
    if missing_compose:
        fail(f"deployment env table does not cover Compose: {sorted(missing_compose)}")
    return sorted(APP_KEYS | COMPOSE_KEYS | BUILD_METADATA_KEYS)


def audit_server_env(app_path: Path, deployment_path: Path | None = None) -> dict:
    """在不输出值的前提下审计受保护文件中的键。

    旧题库工作台桥接键已从后端删除，因此既不算未知键，也不属于 app.env
    的缺失项；旧文件里仍存在的三个历史键只作为迁移/剥离提示报告。

    Args:
        app_path: 受保护的 app.env 路径。
        deployment_path: 可选的 .env.release 路径。

    Returns:
        只包含键名、数量和分类的审计结果。
    """
    values = parse_env(app_path)
    result = {
        "app_keys": len(values),
        "unknown": sorted(
            set(values) - APP_KEYS - BUILD_METADATA_KEYS - LEGACY_APP_KEYS
        ),
        "legacy_workbench_in_app": sorted(LEGACY_APP_KEYS & set(values)),
        "missing_required": sorted(
            (REQUIRED_APP_KEYS - GENERATED_APP_KEYS | BUILD_METADATA_KEYS) - set(values)
        ),
        "empty_required": sorted(
            key for key in (REQUIRED_APP_KEYS - GENERATED_APP_KEYS | BUILD_METADATA_KEYS)
            if key in values and not values[key].strip()
        ),
        "missing_optional": sorted(
            APP_KEYS - REQUIRED_APP_KEYS - set(values)
        ),
    }
    if deployment_path is not None:
        deployment_values = parse_env(deployment_path)
        result.update(
            {
                "deployment_keys": len(deployment_values),
                "deployment_unknown": sorted(
                    set(deployment_values) - COMPOSE_KEYS
                ),
                "deployment_missing": sorted(
                    (COMPOSE_KEYS - {"MIGRATION_DATABASE_URL"}) - set(deployment_values)
                ),
                "deployment_empty": sorted(
                    key for key in (
                        COMPOSE_KEYS - {"MIGRATION_DATABASE_URL"}
                    )
                    if key in deployment_values and not deployment_values[key].strip()
                ),
            }
        )
    return result


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--compose", type=Path, default=ROOT / "compose.production.yml")
    parser.add_argument("--app-template", type=Path)
    parser.add_argument(
        "--deployment-template",
        type=Path,
    )
    parser.add_argument(
        "--audit-app-env",
        type=Path,
        help="audit a protected app.env without printing values",
    )
    parser.add_argument(
        "--audit-deployment-env",
        type=Path,
        help="audit a generated .env.release without printing values",
    )
    args = parser.parse_args()
    try:
        if args.audit_app_env:
            report = audit_server_env(args.audit_app_env, args.audit_deployment_env)
            print(json.dumps(report, indent=2, sort_keys=True))
            failed = any(report.get(key) for key in (
                "unknown", "missing_required", "empty_required",
                "deployment_unknown", "deployment_missing", "deployment_empty",
            ))
            return 1 if failed else 0
        keys = validate(
            args.compose,
            args.app_template or ROOT / "app.env.example",
            args.deployment_template or ROOT / "deployment.env.example",
        )
    except (OSError, ValueError, yaml.YAMLError) as exc:
        print(f"deployment contract invalid: {exc}", file=sys.stderr)
        return 1
    print(f"deployment contract valid ({len(keys)} documented variables)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
