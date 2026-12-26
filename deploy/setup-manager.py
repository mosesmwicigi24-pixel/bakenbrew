#!/usr/bin/env python3
"""Create and verify the first named manager from the café VPS terminal."""

import argparse
from contextlib import closing
from getpass import GetPassWarning, getpass
from http.client import HTTPException, HTTPSConnection
from http.cookies import SimpleCookie
import json
from pathlib import Path
import re
import warnings


HOST = "cafehub.bethanyhouse.co.ke"
SESSION = "cafe_management_session"
LOGIN = "/api/staff/login"
USERS = "/api/staff/users"


def request(method, path, expected, body=None, session=None):
    headers = {"Origin": f"https://{HOST}"}
    if session:
        headers["Cookie"] = f"{SESSION}={session}"
    if body is not None:
        headers["Content-Type"] = "application/json"
    with closing(HTTPSConnection(HOST, timeout=12)) as connection:
        connection.request(method, path, json.dumps(body) if body is not None else None, headers)
        response = connection.getresponse()
        if response.status != expected:
            raise RuntimeError(f"{method} {path} returned HTTP {response.status}.")
        cookie = SimpleCookie(response.getheader("Set-Cookie", ""))
        return json.load(response), cookie


def sign_in(password, username=""):
    _, cookies = request("POST", LOGIN, 200, {"username": username, "password": password})
    session = cookies.get(SESSION)
    if not session or not session["secure"] or not session["httponly"]:
        raise RuntimeError("The Hub did not return the expected protected sign-in cookie.")
    return session.value


def sign_out(session):
    try:
        request("POST", "/api/staff/logout", 200, session=session)
    except (RuntimeError, OSError, HTTPException, ValueError):
        print("Session cleanup could not be confirmed.")


def enabled_manager(user):
    return user["role"] == "manager" and user["enabled"] is True


def setup(username, display_name):
    env = Path(__file__).resolve().parents[1] / ".env"
    if env.is_symlink() or not env.is_file() or env.stat().st_mode & 0o077:
        raise RuntimeError("Run from the café VPS checkout with its private .env file.")
    bootstrap = re.findall(r"^STAFF_PASSWORD=([a-f0-9]{64})$", env.read_text(), re.MULTILINE)
    if len(bootstrap) != 1:
        raise RuntimeError("The bootstrap-generated staff credential is unavailable. Use Team access if a manager is already enrolled.")

    initial_session = sign_in(bootstrap[0])
    try:
        payload, _ = request("GET", USERS, 200, session=initial_session)
        users = payload["users"]
        existing = next((user for user in users if user["username"] == username), None)
        if existing and not enabled_manager(existing):
            raise RuntimeError("The requested username already belongs to another staff role or is disabled.")
        if not existing and any(map(enabled_manager, users)):
            raise RuntimeError("A named manager already exists. Use Team access for more accounts.")

        with warnings.catch_warnings():
            warnings.simplefilter("error", GetPassWarning)
            password = getpass("Existing manager password: " if existing else "New manager password (12–128 characters): ")
            if not existing:
                if not 12 <= len(password) <= 128 or password != getpass("Confirm manager password: "):
                    raise RuntimeError("Password length or confirmation did not match.")
        if not existing:
            request("POST", USERS, 201, {
                "username": username, "displayName": display_name, "role": "manager", "password": password,
            }, initial_session)
    finally:
        sign_out(initial_session)

    manager_session = sign_in(password, username)
    try:
        payload, _ = request("GET", USERS, 200, session=manager_session)
        if not any(user["username"] == username and enabled_manager(user) for user in payload["users"]):
            raise RuntimeError("The named account did not verify as an enabled manager.")
    finally:
        sign_out(manager_session)
    print(f"Manager {username} verified at https://{HOST}/hub")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("username", help="staff username for the first manager")
    parser.add_argument("display_name", help="display name shown in the staff Hub")
    args = parser.parse_args()
    username = args.username.strip().lower()
    display_name = args.display_name.strip()
    if not re.fullmatch(r"[a-z0-9][a-z0-9._-]{2,39}", username) or username == "bootstrap-manager":
        parser.error("Choose a 3–40 character staff username.")
    if not 1 <= len(display_name) <= 80:
        parser.error("Choose a display name of up to 80 characters.")
    try:
        setup(username, display_name)
    except (OSError, HTTPException, GetPassWarning, EOFError, ValueError, KeyError):
        parser.exit(1, "Could not complete setup. Confirm the Hub's HTTPS service and use an interactive VPS terminal.\n")
    except RuntimeError as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
