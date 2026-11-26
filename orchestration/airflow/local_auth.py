"""Use only the Airflow passwords supplied with the local stand."""

from pathlib import Path

from airflow.api_fastapi.auth.managers.simple.simple_auth_manager import SimpleAuthManager

from scripts.local_stack.config import AIRFLOW_USERS, read_json, valid_value


class LocalAuthManager(SimpleAuthManager):
    def init(self):
        # The standard init generates and displays passwords for missing users.
        path = Path(self.get_generated_password_file())
        users = [user["username"] for user in self.get_users()]
        values = read_json(path)
        if not isinstance(values, dict) or any(
            not valid_value(AIRFLOW_USERS, username, values.get(username)) for username in users
        ):
            raise ValueError(f"Проверьте предоставленные пароли Airflow в {path}")
