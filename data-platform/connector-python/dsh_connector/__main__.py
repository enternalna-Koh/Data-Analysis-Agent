import os
import uvicorn


def main():
    host = os.environ.get("DATA_CONNECTOR_HOST", "127.0.0.1")
    if host != "127.0.0.1":
        raise RuntimeError("The private connector must bind to 127.0.0.1")
    uvicorn.run("dsh_connector.app:app", host=host, port=int(os.environ.get("DATA_CONNECTOR_PORT", "8097")), access_log=False, log_level="warning", timeout_graceful_shutdown=10)


if __name__ == "__main__":
    main()
