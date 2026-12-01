# Banner renderer for the monthly invoice recap: Playwright browsers + the
# matching Python package (the base image ships the browsers only).
FROM mcr.microsoft.com/playwright/python:v1.49.1-noble
RUN pip install --no-cache-dir --break-system-packages playwright==1.49.1
