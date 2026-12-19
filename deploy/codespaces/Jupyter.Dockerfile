FROM python:3.11-slim-bookworm
RUN groupadd -g 1000 jupyteruser && useradd -m -u 1000 -g 1000 jupyteruser
RUN apt-get update \
 && apt-get install -y --no-install-recommends libgomp1 \
 && rm -rf /var/lib/apt/lists/*
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir -r /tmp/requirements.txt && rm -f /tmp/requirements.txt
COPY quant_market.py /tmp/quant_market.py
RUN install -m 0644 /tmp/quant_market.py "$(python -c 'import sysconfig; print(sysconfig.get_paths()["purelib"])')/quant_market.py" \
 && rm -f /tmp/quant_market.py
COPY extension /tmp/extension
RUN pip install --no-cache-dir /tmp/extension && jupyter server extension enable jupyter_briefer_extension --sys-prefix
USER jupyteruser
WORKDIR /home/jupyteruser
CMD ["jupyter", "server", "--ip=0.0.0.0", "--port=8888", "--no-browser", "--ServerApp.root_dir=/home/jupyteruser", "--ZMQChannelsWebsocketConnection.iopub_data_rate_limit=1.0e10", "--ZMQChannelsWebsocketConnection.iopub_msg_rate_limit=1.0e6"]
