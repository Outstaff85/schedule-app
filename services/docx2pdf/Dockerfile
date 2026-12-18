# docx2pdf: LibreOffice (headless) for Word contract templates (docs/contracts.md → Word templates, D7).
FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends libreoffice-writer-nogui fonts-culmus fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*
# a LibreOffice profile made once, here: each conversion copies it (convert.py, LO_PROFILE_SEED) instead of making a
# fresh one; the build goes on without it (a fresh profile per call, as before) if LibreOffice made none
RUN soffice -env:UserInstallation=file:///opt/lo-profile --headless --norestore --nolockcheck --terminate_after_init || true
ENV LO_PROFILE_SEED=/opt/lo-profile
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY convert.py main.py ./
ENV PYTHONUNBUFFERED=1
# one conversion per instance (Cloud Run concurrency 1): one worker, one thread
CMD exec gunicorn --bind :$PORT --workers 1 --threads 1 --timeout 120 main:app
