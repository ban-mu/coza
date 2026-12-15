"""服务配置：全部支持通过环境变量 / .env 覆盖。"""

from pathlib import Path
from urllib.parse import quote_plus

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    app_name: str = "Coast AI Service"
    jwt_secret: str = "coast-dev-secret-please-change-in-production"
    jwt_expire_minutes: int = 720

    # 演示账号（真实环境由企业 SSO / Java 网关负责）
    demo_username: str = "test"
    demo_password: str = "123456"
    demo_display_name: str = "演示账号"
    demo_role: str = "admin"
    demo_token_quota: int = 200_000

    # 主模型（OpenAI 兼容协议，默认走千问 DashScope）
    llm_api_key: str = ""
    llm_base_url: str = "https://dashscope.aliyuncs.com/compatible-mode/v1"
    llm_model: str = "qwen3.8-flash"
    summary_model: str = ""
    summary_timeout: float = 8.0
    assistant_max_tokens: int = 4096

    # 向量化模型（DeepSeek 无公开 Embedding 接口，默认复用千问）
    embedding_api_key: str = ""
    embedding_base_url: str = ""
    embedding_model: str = "text-embedding-v3"

    vector_store_path: str = "./data/vectors.json"
    upload_dir: str = "./data/uploads"
    registry_path: str = "./data/rag_docs.json"

    chunk_size: int = 500
    chunk_overlap: int = 50
    rag_top_k: int = 4

    # 内部调用：网关转发时校验此 Token，命中则信任 X-User-Name，不再验用户 JWT
    internal_token: str = ""

    # Agent 循环
    agent_max_steps: int = 6
    agent_tool_timeout: float = 15.0
    agent_use_rag: bool = True

    # 企业版 Agent 运行持久化：MySQL。
    # DATABASE_URL 给完整串时优先使用，否则用 DB_* 拼装。
    database_url: str = ""
    db_host: str = "127.0.0.1"
    db_port: int = 3306
    db_user: str = "coast_agent"
    db_password: str = ""
    db_name: str = "coast_agent"

    cors_origins: str = "*"

    @property
    def allowed_origins(self) -> list[str]:
        return [origin.strip() for origin in self.cors_origins.split(",") if origin.strip()]

    @property
    def database_dsn(self) -> str:
        """实际使用的连接串：显式 DATABASE_URL 优先，否则按 DB_* 拼 MySQL。"""
        if self.database_url:
            return self.database_url
        return (
            f"mysql+aiomysql://{quote_plus(self.db_user)}:{quote_plus(self.db_password)}"
            f"@{self.db_host}:{self.db_port}/{self.db_name}?charset=utf8mb4"
        )

    def ensure_dirs(self) -> None:
        Path(self.upload_dir).mkdir(parents=True, exist_ok=True)
        Path(self.vector_store_path).parent.mkdir(parents=True, exist_ok=True)
        Path(self.registry_path).parent.mkdir(parents=True, exist_ok=True)


settings = Settings()
