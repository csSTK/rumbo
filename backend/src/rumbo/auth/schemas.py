import uuid

from pydantic import BaseModel, EmailStr, field_validator


class LinkRequest(BaseModel):
    email: EmailStr

    @field_validator("email", mode="after")
    @classmethod
    def _normalize(cls, value: str) -> str:
        return value.strip().lower()


class UserOut(BaseModel):
    id: uuid.UUID
    email: str
    display_name: str
