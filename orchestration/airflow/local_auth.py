"""Use only the Airflow passwords supplied with the local stand."""

from pathlib import Path

from airflow.api_fastapi.auth.managers.simple.simple_auth_manager import SimpleAuthManager

from scripts.local_stack.config import AIRFLOW_USERS, read_json, valid_value
from .schedule import PROCESSING_TIME_KEY


class LocalAuthManager(SimpleAuthManager):
    def deserialize_user(self, token):
        user = super().deserialize_user(token)
        if not any(entry["username"] == user.get_id() for entry in self.get_users()):
            raise ValueError("The user is no longer configured for this Airflow stand")
        return user

    def is_authorized_variable(self, *, method, user, details=None):
        if (user.get_id() == "bff-trigger" and details and details.key == PROCESSING_TIME_KEY
                and method in {"GET", "POST", "PUT"}):
            return True
        return super().is_authorized_variable(method=method, user=user, details=details)

    def init(self):
        # The standard init generates and displays passwords for missing users.
        path = Path(self.get_generated_password_file())
        users = [user["username"] for user in self.get_users()]
        values = read_json(path)
        if not isinstance(values, dict) or any(
            not valid_value(AIRFLOW_USERS, username, values.get(username)) for username in users
        ):
            raise ValueError(f"Проверьте предоставленные пароли Airflow в {path}")
