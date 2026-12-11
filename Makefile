.PHONY: run

run:
	@(until nc -z localhost 8000 2>/dev/null; do sleep 0.1; done; open http://localhost:8000/index.html) & \
	opener=$$!; trap "kill $$opener 2>/dev/null" EXIT; \
	python3 -m http.server 8000
