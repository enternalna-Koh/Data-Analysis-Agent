FROM python:3.11-slim-bookworm
RUN groupadd -g 1000 jupyteruser && useradd -m -u 1000 -g 1000 jupyteruser
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir -r /tmp/requirements.txt
COPY extension /tmp/extension
RUN pip install --no-cache-dir /tmp/extension && jupyter server extension enable jupyter_briefer_extension --sys-prefix
USER jupyteruser
WORKDIR /home/jupyteruser
CMD ["jupyter", "server", "--ip=0.0.0.0", "--port=8888", "--no-browser", "--ServerApp.root_dir=/home/jupyteruser", "--ZMQChannelsWebsocketConnection.iopub_data_rate_limit=1.0e10", "--ZMQChannelsWebsocketConnection.iopub_msg_rate_limit=1.0e6"]
