extends Node2D
# Tiny real game: hold D to move the square, click the button to score. Used to test ghost-test for real.
var x := 100.0
var score := 0

func _ready():
	$Button.pressed.connect(func(): score += 1; print("score ", score))
	print("ready ", RenderingServer.get_video_adapter_name())

func _process(delta):
	if Input.is_action_pressed("move_right"):
		x += 200.0 * delta
	queue_redraw()

func _draw():
	draw_rect(Rect2(0, 0, 640, 360), Color(0.1, 0.2, 0.4))
	draw_rect(Rect2(x, 160, 60, 60), Color(1, 0.6, 0))
